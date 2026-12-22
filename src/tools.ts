import { z } from 'zod';

/**
 * One id, as a string. Models sometimes wrap it in a list (jobId: ["abc"]) when they resume
 * a call; a list of exactly one is taken as that id instead of failing the whole call.
 * The JSON schema the client sees stays a plain string.
 */
export const oneId = <T extends z.ZodTypeAny>(s: T) => z.preprocess((v) => (Array.isArray(v) && v.length === 1 ? v[0] : v), s);
import { readImageDimensions } from './image-dimensions.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { VividClient, VividApiError, extensionFor, fixExtension, sleep } from './client.js';
import { ensureBeatAnalysis, editUrlFor, importMedia, loadProject, newProject, saveProject, summarize, subtitlesOf, type AiCommand, type MediaImport } from './editor.js';
import { openHeadlessProject, projectSchemaV2 } from 'vivid-editor-core';
import { resolveAssetUrl } from './editor.js';
import { commandsSchema, flatCommandsSchema, parseCommands } from './commands-schema.js';

// ── API shapes (subset we surface) ─────────────────────────────────────────

interface PublicUser {
  id: string; email: string; name: string | null; plan: string; credits: number; lang?: string;
}

interface AiModel {
  slug: string; display_name: string; provider: string; type: string; description: string | null;
  credits_per_use: number; credits_per_second: number; speed: string; tier_access: string | string[];
  icon?: string; capabilities?: Record<string, unknown>;
}

interface ChatModel {
  slug: string; name: string; family: string; provider: string; description: string | null;
  creditsPerMTokens: { input: number; output: number }; supportsReasoningEffort: boolean;
}

interface ChatResult {
  text: string; model: string; family: string; usage: { inputTokens: number; outputTokens: number };
  credits: number; providerCredits?: number; creditsRemaining: number;
}

interface Job {
  id: string; type: string; status: string; input?: string | Record<string, unknown>;
  output?: string | Record<string, unknown>; credits_used: number; created_at: string; project_id?: string | null;
  assets?: Asset[];
}

interface Asset {
  id: string; job_id: string | null; type: string; category?: string; filename: string;
  is_favorite: number | boolean; is_public: number | boolean; share_token?: string | null; created_at: string;
  thumbUrl?: string;
  /** What the file is and what to tell the audience when publishing it (AI Act art. 50). null = the user's own upload. */
  disclosure?: { kind: 'avatar' | 'product_photo' | 'concept' | 'generated'; notice: string } | null;
}

interface MentionItem {
  id: string; label: string; type: 'product' | 'testimonial'; assetId: string; metadata?: Record<string, unknown>; isPublic?: boolean;
}

/**
 * Resolve saved products / testimonials given by name (case-insensitive,
 * accents ignored, "#"/"@" prefix tolerated) or by asset id. Throws with the
 * available names when something does not match.
 */
export async function resolveReferences(client: VividClient, kind: MentionItem['type'], wanted: string[] | undefined, projectId?: string): Promise<string[]> {
  if (!wanted || wanted.length === 0) return [];
  const { data } = await client.get<MentionItem[]>('/api/assets/mentionable', { project_id: projectId });
  const pool = data.filter((m) => m.type === kind);
  const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^[#@]/, '').replace(/[\s_-]+/g, ' ').trim().toLowerCase();
  const ids: string[] = [];
  const missing: string[] = [];
  for (const w of wanted) {
    const key = norm(w);
    const hit = pool.find((m) => m.assetId === w || m.id === w)
      ?? pool.find((m) => norm(m.label) === key)
      ?? pool.find((m) => norm(m.label).includes(key) || key.includes(norm(m.label)));
    if (hit) { if (!ids.includes(hit.assetId)) ids.push(hit.assetId); } else missing.push(w);
  }
  if (missing.length) {
    const names = pool.map((m) => m.label).slice(0, 40).join(', ') || 'none';
    throw new VividApiError(`${kind === 'product' ? 'Product' : 'Testimonial'} not found: ${missing.join(', ')}. Available ${kind}s: ${names}`, 404);
  }
  return ids;
}

interface AnalyzeStatus {
  status: string; error?: string | null; generatedAssetId?: string | null; originalAssetId?: string | null;
  analysis?: { title?: string; description?: string; category?: string; colors?: unknown; material?: string; finish?: string; style?: string; keywords?: unknown } | null;
}

interface TestimonialStatus {
  status: 'processing' | 'completed' | 'failed'; compositeAssetId?: string; personId?: string; description?: Record<string, unknown>; error?: string;
}

interface ImageGenResult {
  jobId: string; status: 'processing' | 'completed' | 'failed'; assetId?: string; downloadUrl?: string; error?: string;
  jobIds?: string[]; creditsRemaining?: number;
}

interface VideoGenResult {
  jobId: string; taskId?: string; estimatedTime?: string; statusUrl?: string; creditsRemaining?: number; warning?: string;
  routing?: unknown; requiresConfirmation?: boolean; confirmOptions?: unknown;
}

interface JobStatus {
  jobId: string; status: string; assetId?: string; downloadUrl?: string; error?: string; taskId?: string;
}

interface RenderJob {
  id: string; status: 'queued' | 'rendering' | 'completed' | 'failed' | 'cancelled'; projectAssetId: string;
  executor: string | null; progress: number; options: { name?: string }; outputAssetId: string | null;
  downloadUrl?: string; error: string | null; openUrl: string; createdAt: string;
}

/**
 * What only a server running on the user's machine can do. The stdio server
 * passes the Node implementation (see tools-local.ts); the remote Worker
 * passes nothing, and the tools then skip local side effects (outputDir /
 * outputPath are ignored, vivid_download_asset is not registered).
 */
export interface LocalIo {
  mkdir(dir: string): Promise<void>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  join(...parts: string[]): string;
  openInBrowser(url: string): boolean;
  /** Shrinks a local photo the analysis would refuse (> 15 MP or 15 MB); see fit-image.ts. */
  fitImage?(bytes: Uint8Array, contentType: string, filename: string): { bytes: Uint8Array; contentType: string; filename: string; resized?: { from: [number, number]; to: [number, number] } };
}

/**
 * Which directory the server is listed in. `openai` is the ChatGPT connector
 * (mcp.vividai.tv/chatgpt): OpenAI's plugin guidelines forbid selling digital
 * goods or linking to checkout, pass-through LLM chat, and taking media of a
 * real person whose consent is not recorded elsewhere — so that profile has no
 * vivid_buy_credits / vivid_chat, no person photos or foreign audio as inputs
 * (every foreign image goes through the API's person check, see vividImage),
 * leaner replies (no timestamps, raw dumps or diagnostics) and a neutral
 * out-of-credits message pointing to an informational page.
 */
/** Persona fields read by /api/ai/create-testimonial-scratch (vivid-workers routes/testimonial.ts). */
const PERSONA_FIELDS = ['gender', 'age', 'ethnicity', 'species', 'bodyType', 'faceShape', 'nose', 'mouth', 'eyeShape', 'eyeColor', 'hairColor', 'hairStyle', 'hairTexture', 'skinType', 'skinColor', 'expression', 'accessories', 'distinguishingMarks'] as const;

export type ToolProfile = 'default' | 'openai';

export interface ToolOptions { profile?: ToolProfile }

/** Informational page about credits and plans, with no checkout or upgrade
 *  button (OpenAI guidelines), for the openai profile. */
export const CREDITS_INFO_URL = 'https://vividai.tv/credits';

/** GET /api/billing/topup — the subset the MCP reads. */
interface TopupInfo {
  packs: Array<{ id: string; credits: number; priceCents: number }>;
  currency: 'eur' | 'usd';
  autoTopup: { enabled: boolean; threshold: number };
}

// ── helpers ────────────────────────────────────────────────────────────────

const text = (s: string): CallToolResult => ({ content: [{ type: 'text', text: s }] });
const json = (v: unknown): CallToolResult => text(JSON.stringify(v, null, 2));
const fail = (msg: string): CallToolResult => ({ content: [{ type: 'text', text: msg }], isError: true });

function parseJson<T = Record<string, unknown>>(v: unknown): T | undefined {
  if (v == null) return undefined;
  if (typeof v === 'object') return v as T;
  try { return JSON.parse(String(v)) as T; } catch { return undefined; }
}

const DEFAULT_TOPUP_URL = 'https://vividai.tv/billing/topup';

/**
 * What the agent should do when credits run out (docs/credit-topup.md in
 * vivid-workers). The agent can never pay: it shows the link, the user
 * confirms and pays in the browser, then the agent retries the same call.
 */
export function outOfCreditsHint(details?: Record<string, unknown>, profile: ToolProfile = 'default'): string {
  if (profile === 'openai') {
    return `The account does not have enough VIVID credits for this request. Tell the user, and that credits and plans are managed from their VIVID account on vividai.tv (how credits work: ${CREDITS_INFO_URL}). Do not retry until they say the balance has changed.`;
  }
  const url = typeof details?.topupUrl === 'string' ? details.topupUrl : DEFAULT_TOPUP_URL;
  switch (details?.autoTopup) {
    case 'charged':
    case 'pending':
      return 'Auto top-up has just added credits to the account. Retry the same call now.';
    case 'cap_reached':
      return `Auto top-up reached the monthly limit the user set. Ask the user to raise the limit or buy a pack here: ${url} — then retry the same call.`;
    case 'daily_limit':
      return `Auto top-up already ran the maximum number of times today. Ask the user to buy a pack here: ${url} — then retry the same call.`;
    case 'failed':
      return `Auto top-up could not charge the saved card and switched itself off. Ask the user to open ${url} to pay and turn it back on — then retry the same call.`;
    default:
      return `Not enough credits. Show the user this link to top up — they choose a pack and pay in their browser; you cannot pay for them: ${url} . When they say it is done, retry the same call (completed jobs are kept). They can also tick "auto top-up" there so long jobs do not stop again.`;
  }
}

/** Wrap a tool handler so API errors become readable tool errors, not crashes. */
function guarded<A>(
  fn: (args: A) => Promise<CallToolResult>,
  ctx: { profile: ToolProfile; local: boolean } = { profile: 'default', local: true },
): (args: A) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return await fn(args);
    } catch (err) {
      if (err instanceof VividApiError) {
        if (err.status === 402 || /crediti insufficienti|insufficient credits|not enough credits/i.test(err.message)) {
          return fail(`VIVID API error ${err.status}: ${err.message}\n${outOfCreditsHint(err.details, ctx.profile)}`);
        }
        const hint = err.status !== 401 ? ''
          : ctx.local ? ' (check VIVID_API_KEY — generate one in Settings on vividai.tv)'
          : ' (the VIVID connection is no longer valid — ask the user to reconnect the VIVID app)';
        return fail(`VIVID API error ${err.status}: ${err.message}${hint}`);
      }
      return fail(err instanceof Error ? err.message : String(err));
    }
  };
}

/**
 * A voice or track VIVID synthesised: TTS lands under tmp/tts/, music under
 * tmp/music/ on the API host. User uploads go to tmp/audio/ and do not count.
 */
export function isVividGeneratedAudio(client: VividClient, url: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === new URL(client.apiUrl).origin && /^\/api\/temp\/tmp\/(tts|music)\/[^/]+$/.test(u.pathname);
  } catch { return false; }
}

/**
 * Media a VIVID account already holds: gallery downloads (/api/assets/:id/download,
 * signed or not) and temp files VIVID wrote itself — voices, music, and uploads
 * that passed the person check (tmp/checked/).
 */
export function isVividMedia(client: VividClient, url: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === new URL(client.apiUrl).origin
      && (/^\/api\/assets\/[^/]+\/download$/.test(u.pathname) || /^\/api\/temp\/tmp\/(checked|tts|music)\/[^/]+$/.test(u.pathname));
  } catch { return false; }
}

/** Keep the listed keys that are set. */
function pick<T extends object>(v: T, keys: string[]): Partial<T> {
  return Object.fromEntries(keys.filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => [k, (v as Record<string, unknown>)[k]])) as Partial<T>;
}

function summariseModel(m: AiModel) {
  const caps = (m.capabilities ?? {}) as Record<string, unknown>;
  const pricing = (caps.pricing ?? (m as unknown as { pricing?: unknown }).pricing) as Record<string, number> | undefined;
  const summary: Record<string, unknown> = {
    slug: m.slug,
    name: m.display_name,
    provider: m.provider,
    speed: m.speed,
    tiers: typeof m.tier_access === 'string' ? safeArray(m.tier_access) : m.tier_access,
  };
  if (m.type === 'video') {
    if (m.credits_per_second) summary.creditsPerSecond = m.credits_per_second;
    if (pricing) summary.pricingPerSecond = pricing;
    // Models priced per generation: a flat rate, or a resolution × duration
    // grid (Gemini Omni) — surface them or the model looks free.
    if (caps.flatCredits) summary.creditsPerVideo = caps.flatCredits;
    if (caps.creditTable) summary.creditsByResolutionAndDuration = caps.creditTable;
    if (caps.videoInputCredits) summary.creditsWithSourceVideo = caps.videoInputCredits;
    // Seedance 2.x: with reference videos the rate drops but the uploaded
    // seconds are billed too — (input + output) × rate.
    // HappyWan Prime: the input seconds have their own (lower) rate.
    if (caps.videoRefPricing) {
      summary.creditsPerSecondWithReferenceVideo = caps.videoRefInputPricing
        ? { outputRates: caps.videoRefPricing, inputRates: caps.videoRefInputPricing, billedOn: 'reference video seconds × inputRates + output seconds × outputRates' }
        : { rates: caps.videoRefPricing, billedOn: 'reference video seconds + output seconds' };
    }
    if (caps.supportsVideoReference) {
      summary.referenceVideos = Object.fromEntries(Object.entries({
        max: caps.videoReferenceCount, minSecondsEach: caps.videoReferenceMinS, maxSecondsEach: caps.videoReferenceMaxS,
        maxSecondsTotal: caps.videoReferenceMaxTotalS, minPixels: caps.videoReferenceMinPixels, maxPixels: caps.videoReferenceMaxPixels,
      }).filter(([, v]) => v != null));
    }
    summary.durations = caps.durations;
    summary.resolutions = caps.resolutions;
    summary.aspectRatios = caps.aspectRatios;
    summary.supports = Object.entries(caps)
      .filter(([k, v]) => k.startsWith('supports') && v === true)
      .map(([k]) => k.replace(/^supports/, '').replace(/^[A-Z]/, (c) => c.toLowerCase()));
    if (caps.maxReferenceImages) summary.maxReferenceImages = caps.maxReferenceImages;
    // Audio-driven models: the clip length comes from the audio (talking heads)
    // or from the source video (lip-sync on a video) — `duration` is ignored.
    if (caps.supportsTalkingHead && caps.durationFromAudio) {
      summary.talkingHead = Object.fromEntries(Object.entries({
        inputs: 'startFrameUrl (portrait) + audioFileUrls[0] (voice)',
        billedOn: 'seconds of audio (duration is ignored)',
        audioMinSeconds: caps.audioMinSeconds, audioMaxSeconds: caps.audioMaxSeconds,
        audioFormats: caps.audioFormats, promptMaxChars: caps.promptMaxChars,
      }).filter(([, v]) => v != null));
    }
    if (caps.supportsLipsyncVideo) {
      summary.lipsyncVideo = Object.fromEntries(Object.entries({
        inputs: 'referenceVideoUrls[0] (the video to fix) + audioFileUrls[0] (the voice); no prompt, no frames',
        billedOn: 'seconds of the source video, rounded up (duration is ignored)',
        sourceVideoMaxSeconds: caps.sourceVideoMaxSeconds,
        output: 'the same video, mouth re-synced to the audio; cut to the shorter of video and audio',
      }).filter(([, v]) => v != null));
    }
    // Seedance 2.5: draft:true previews at 480p, vivid_finalize_video_draft renders the same shot natively.
    const draft = caps.draft as { resolution?: string; finalResolution?: string; finalCreditsPerSecond?: number; validDays?: number } | undefined;
    if (draft) {
      summary.draft = {
        previewResolution: draft.resolution, finalResolution: draft.finalResolution,
        finalCreditsPerSecond: draft.finalCreditsPerSecond, validDays: draft.validDays,
        how: 'vivid_generate_video draft=true, then vivid_finalize_video_draft with its jobId',
      };
    }
  } else {
    summary.creditsPerImage = m.credits_per_use;
    if (caps.creditRates) summary.creditRates = caps.creditRates;
    // Nano Banana 3: each reference image is billed on top, at cost.
    if (caps.creditsPerReference) summary.creditsPerReferenceImage = caps.creditsPerReference;
    if (caps.maxImages) summary.maxReferenceImages = caps.maxImages;
    if (caps.aspectRatios) summary.aspectRatios = caps.aspectRatios;
    if (caps.resolutions) summary.resolutions = caps.resolutions;
  }
  if (m.description) summary.description = m.description;
  return summary;
}

function safeArray(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}

async function pollUntilDone(
  fetchStatus: () => Promise<JobStatus>,
  timeoutMs: number,
  intervalMs: number,
): Promise<JobStatus> {
  const deadline = Date.now() + timeoutMs;
  let last: JobStatus | undefined;
  while (Date.now() < deadline) {
    last = await fetchStatus();
    if (last.status === 'completed' || last.status === 'failed' || last.status === 'cancelled') return last;
    await sleep(intervalMs);
  }
  return last ?? { jobId: '', status: 'processing' };
}

// ── registration ───────────────────────────────────────────────────────────

export function registerTools(server: McpServer, client: VividClient, io?: LocalIo, opts: ToolOptions = {}): void {
  const profile: ToolProfile = opts.profile ?? 'default';
  const openai = profile === 'openai';
  const g = <A>(fn: (args: A) => Promise<CallToolResult>) => guarded(fn, { profile, local: !!io });
  /** Schema fields the openai profile does not take (see ToolProfile). */
  const notOpenai = <T extends object>(shape: T): T => (openai ? ({} as T) : shape);
  const abs = (p?: string) => (p ? client.url(p) : undefined);
  /** Text for the local server vs the hosted connector (no filesystem there). */
  const L = (local: string, remote: string) => (io ? local : remote);
  /** Schema fields that only make sense with a filesystem (outputDir / outputPath). */
  const localOnly = <T extends object>(shape: T): T => (io ? shape : ({} as T));
  const remoteOnly = <T extends object>(shape: T): T => (io ? ({} as T) : shape);
  /** Hosted connectors (Claude.ai, ChatGPT) cut a tool call after about a
   *  minute: there the long-running tools wait ~40 s, then hand back an id. */
  const WAIT = (localSec: number) => (io ? localSec : 40);
  /** How long a tool may still wait, in ms. Hosted: what is left of ~45 s
   *  since the call started — the person check alone takes ~20 s per image
   *  (in parallel), and 20 s + a 40 s wait ran past ChatGPT's cut (23/10). */
  const remaining = (startedAt: number, sec: number) =>
    io ? sec * 1000 : Math.max(3000, Math.min(sec * 1000, 45_000 - (Date.now() - startedAt)));
  /** openai profile: timestamps are dropped from replies (data minimisation). */
  const when = (v?: string | null) => (openai ? undefined : v);

  /**
   * openai profile: a foreign image reaches generation only after the API's
   * person check (temp-upload personCheck=1 → 422 on a recognisable person),
   * which re-hosts it under tmp/checked/. Gallery assets and VIVID's own
   * outputs pass as they are. Other profiles: unchanged.
   */
  const vividImage = async (url: string): Promise<string> =>
    !openai || isVividMedia(client, url) ? url : (await client.tempUpload(url, { personCheck: true })).url;
  const vividImages = async (urls?: string[]) => (urls?.length ? Promise.all(urls.map(vividImage)) : urls);

  /**
   * A download link a human can click. `/api/assets/:id/download` needs the
   * X-API-Key header, so the bare URL dies with AUTH_REQUIRED when the client
   * renders it as a link and the user clicks it in a browser. Takes whatever
   * we have — the path the API returned, an absolute URL, or a bare asset id —
   * and returns the signed, expiring twin.
   */
  const dl = async (pathOrId?: string): Promise<string | undefined> => {
    if (!pathOrId) return undefined;
    if (/[?&]sig=/.test(pathOrId)) return abs(pathOrId); // already signed by the API
    const m = /\/api\/assets\/([^/?#]+)\/download/.exec(pathOrId);
    const id = m ? m[1]! : (pathOrId.includes('/') ? undefined : pathOrId);
    return id ? client.downloadLink(id) : abs(pathOrId);
  };

  server.registerTool('vivid_whoami', {
    title: 'Who am I on VIVID',
    description: 'Return the VIVID account linked to the API key: name, email, plan and remaining credits. Call this first to check the connection.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async () => {
    const { data } = await client.get<PublicUser>('/api/me');
    // Best effort: an older API has no /billing/topup, whoami must still answer.
    const auto = openai ? undefined : (await client.get<TopupInfo>('/api/billing/topup').then((r) => r.data).catch(() => undefined))?.autoTopup;
    return json({
      id: data.id, email: data.email, name: data.name, plan: data.plan, credits: data.credits, lang: data.lang,
      ...(auto ? { autoTopup: auto.enabled ? { enabled: true, threshold: auto.threshold } : { enabled: false } } : {}),
    });
  }));

  if (!openai) {
  server.registerTool('vivid_buy_credits', {
    title: 'Top up credits',
    description: 'Get the link where the user buys a credit pack (500 / 1,500 / 5,000 credits) and can turn on auto top-up. Use it when a call fails for lack of credits or before a big batch that the balance (vivid_whoami) will not cover. This tool never charges anything: the user picks the pack and pays in their browser. Show them the link, wait for them to confirm, then continue.',
    inputSchema: {
      creditsNeeded: z.number().positive().optional().describe('Credits missing for the work you are doing; the page preselects the smallest pack that covers it.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, g(async ({ creditsNeeded }) => {
    const base = client.apiUrl.includes('vividoai') ? 'https://vividai.tv' : client.apiUrl;
    const url = `${base}/billing/topup${creditsNeeded ? `?need=${Math.ceil(creditsNeeded)}` : ''}`;
    const fetched = await client.get<TopupInfo>('/api/billing/topup').then((r) => r.data).catch(() => undefined);
    const topup = Array.isArray(fetched?.packs) && fetched?.autoTopup ? fetched : undefined;
    const packs = topup?.packs.map((p) => ({
      credits: p.credits,
      price: `${topup.currency === 'usd' ? '$' : '€'}${(p.priceCents / 100).toFixed(2)}`,
    }));

    // Clients that support URL elicitation show the link as a confirmation prompt.
    let opened: string | undefined;
    if (server.server.getClientCapabilities()?.elicitation?.url) {
      try {
        const r = await server.server.elicitInput({
          mode: 'url',
          elicitationId: crypto.randomUUID(),
          url,
          message: creditsNeeded
            ? `VIVID needs about ${Math.ceil(creditsNeeded)} more credits to finish. Open the page to choose a pack and pay.`
            : 'Open VIVID to choose a credit pack and pay.',
        });
        opened = r.action;
      } catch { /* fall back to the plain link */ }
    }

    return json({
      url,
      ...(packs ? { packs } : {}),
      ...(topup ? { autoTopup: { enabled: topup.autoTopup.enabled, threshold: topup.autoTopup.threshold } } : {}),
      ...(opened ? { userAction: opened } : {}),
      next: opened === 'accept'
        ? 'The user opened the page. When they say the payment is done, retry the call that failed.'
        : 'Show the user this link. When they say the payment is done, retry the call that failed.',
    });
  }));
  }

  server.registerTool('vivid_usage', {
    title: 'Monthly usage',
    description: 'Monthly usage summary for the account (analyses, images, videos vs plan limits) and current credits.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async () => {
    const { data } = await client.get<unknown>('/api/ai/usage');
    return json(data);
  }));

  server.registerTool('vivid_list_models', {
    title: 'List AI models',
    description: 'List the AI models available to this account with their cost in credits and capabilities. Use the returned `slug` as the `model` argument of vivid_generate_image / vivid_generate_video. Video models expose durations, resolutions, aspect ratios and what they support (startFrame, endFrame, reference, audio…).',
    inputSchema: {
      type: (openai ? z.enum(['image', 'video']) : z.enum(['image', 'video', 'llm'])).optional()
        .describe(openai ? 'Which catalog to list. Omit to get image + video.' : 'Which catalog to list. Omit to get image + video; "llm" lists the chat models for vivid_chat.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async ({ type }) => {
    if (!openai && (type as string) === 'llm') return json((await client.get<ChatModel[]>('/api/ai/chat/models')).data);
    const list = async (t: 'image' | 'video') => (await client.get<AiModel[]>('/api/ai/models', { type: t })).data.map(summariseModel);
    if (type) return json(await list(type));
    const [image, video] = await Promise.all([list('image'), list('video')]);
    return json({ image, video });
  }));

  if (!openai) {
  server.registerTool('vivid_chat', {
    title: 'Chat with an LLM',
    description: 'Run one chat completion on VIVID\'s LLM routing (Grok, Claude, OpenAI GPT via Kie.ai; Kimi via Wavespeed) paid in credits: provider price + 50%, billed per token (list with vivid_list_models type="llm", prices in credits per 1M tokens). Non-streaming. Pass the full conversation each call (system/user/assistant); image parts as {type:"image_url", image_url:{url}} on vision models. Returns the reply text, token usage and the credits charged.',
    inputSchema: {
      messages: z.array(z.object({
        role: z.enum(['system', 'user', 'assistant']),
        content: z.union([z.string(), z.array(z.union([
          z.object({ type: z.literal('text'), text: z.string() }),
          z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string().url() }) }),
        ]))]),
      })).min(1).max(80),
      model: z.string().optional().describe('Model slug from vivid_list_models type="llm" (grok-4.6, claude-sonnet-5, gpt-5.6-terra, kimi-k2-5…). Default: the account default (Grok 4.6).'),
      maxTokens: z.number().int().min(64).max(16000).default(2000),
      reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).optional().describe('Grok / GPT only.'),
    },
    // spends credits, creates nothing
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    const { data } = await client.post<ChatResult>('/api/ai/chat', { model: a.model, messages: a.messages, maxTokens: a.maxTokens, reasoningEffort: a.reasoningEffort });
    return json(data);
  }));
  }

  server.registerTool('vivid_generate_image', {
    title: 'Generate image',
    description: 'Generate one or more images on VIVID from a text prompt. Feature saved products and testimonials by NAME with `products` / `testimonials` (same as the app\'s #Product / @Testimonial mentions — list them with vivid_list_references), or pass ad-hoc reference image URLs (public URLs, e.g. from vivid_upload_file).' + (openai ? ' People can only be featured as saved testimonials (created with consent in the VIVID web app, or designed from attributes with vivid_create_testimonial): this tool takes no photo of a person.' : '') + ' Credits are charged per image according to the model. By default waits for completion and returns the asset ids and download URLs.',
    inputSchema: {
      prompt: z.string().min(3).describe('What to generate. English works best.'),
      model: z.string().describe('Model slug from vivid_list_models (type=image), e.g. "nano-banana-2". For images that must carry legible text (claims, labels, posters, banners) prefer "ideogram-4.5".'),
      aspectRatio: z.enum(['1:1', '4:3', '3:4', '4:5', '5:4', '16:9', '9:16', '3:2', '2:3']).default('1:1'),
      numImages: z.number().int().min(1).max(4).default(1),
      resolution: z.string().optional().describe('Model-specific, e.g. "1K" | "2K" | "4K" when supported.'),
      quality: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional().describe('Quality tier for models that price by quality (GPT Image 2 / 2.5 / 2.6, Ideogram 4.5): credits grow with quality × resolution — see creditRates in vivid_list_models (e.g. gpt-image-2.5 1K: low 4, medium 5, high 12, xhigh 19, max 39; ideogram-4.5 1K or 2K: low 6, medium 9, high 25 — xhigh/max not supported). Default: medium (high for jewelry).'),
      outputFormat: z.enum(['png', 'gif', 'svg']).optional().describe('File format, only on models whose capabilities.outputFormats list it (today gpt-image-2.6-sunburst / gpt-image-2.6-flare): "gif" = short animated loop (~9 frames, about 336 px whatever the resolution, same price as png), "svg" = vector (+2 credits; logos, icons, flat illustrations). Default png. GIF and SVG can\'t be retouched, upscaled or expanded afterwards.'),
      style: z.string().optional().describe('Optional style preset slug.'),
      products: z.array(z.string()).optional().describe('Saved products to feature, by name (as in the app\'s "#" picker, e.g. "Borsa Nera") or asset id — see vivid_list_references. The product\'s look and geometry are locked like in the app.'),
      testimonials: z.array(z.string()).optional().describe('Saved testimonials / characters to cast, by name (as in the app\'s "@" picker, e.g. "Lina") or asset id — see vivid_list_references. Identity is locked.'),
      objectImageUrls: z.array(z.string().url()).optional().describe(openai
        ? 'Ad-hoc product reference image URLs (for products NOT saved in VIVID). Images showing a recognisable person are refused.'
        : 'Ad-hoc product reference image URLs (for products NOT saved in VIVID).'),
      ...notOpenai({ modelImageUrls: z.array(z.string().url()).optional().describe('Ad-hoc person reference image URLs (for people NOT saved as testimonials).') }),
      contextImageUrls: z.array(z.string().url()).optional().describe(openai ? 'Scene / context reference image URLs (places, props, lighting). Images showing a recognisable person are refused.' : 'Scene / context reference image URLs.'),
      projectId: z.string().optional().describe('Attach the generation to a VIVID project.'),
      wait: z.boolean().default(true).describe('Wait for the generation to finish (polls up to timeoutSec).'),
      timeoutSec: z.number().int().min(10).max(600).default(WAIT(180)).describe(L('Seconds to wait before returning the job ids still running.', 'Seconds to wait before returning the job ids still running — hosted connectors time out after about a minute, keep it short. Never re-generate a job that is still processing: poll it with vivid_job_status.')),
    },
    // spends credits, adds new assets
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    const startedAt = Date.now();
    const [objectImageIds, modelImageIds, objectImageUrls, contextImageUrls] = await Promise.all([
      resolveReferences(client, 'product', a.products, a.projectId),
      resolveReferences(client, 'testimonial', a.testimonials, a.projectId),
      vividImages(a.objectImageUrls),
      vividImages(a.contextImageUrls),
    ]);
    const { data } = await client.post<ImageGenResult>('/api/ai/generate-image-v2', {
      prompt: a.prompt, model: a.model, aspectRatio: a.aspectRatio, numImages: a.numImages,
      resolution: a.resolution, quality: a.quality, style: a.style,
      ...(a.outputFormat && a.outputFormat !== 'png' ? { outputFormat: a.outputFormat } : {}),
      ...(objectImageIds.length ? { objectImageIds } : {}),
      ...(modelImageIds.length ? { modelImageIds } : {}),
      objectImageUrls, modelImageUrls: a.modelImageUrls, contextImageUrls,
      projectId: a.projectId, source: 'mcp',
    });
    const jobIds = data.jobIds?.length ? data.jobIds : [data.jobId];
    if (!a.wait) {
      return json({ jobIds, status: data.status, creditsRemaining: data.creditsRemaining, hint: 'Call vivid_job_status with each jobId to collect the results.' });
    }
    const results = await Promise.all(jobIds.map((jobId) => pollUntilDone(
      async () => (await client.get<JobStatus>(`/api/ai/image-status/${jobId}`)).data,
      remaining(startedAt, a.timeoutSec), 3000,
    )));
    const pending = results.some((r) => r.status !== 'completed' && r.status !== 'failed' && r.status !== 'cancelled');
    return json({
      creditsRemaining: data.creditsRemaining,
      images: await Promise.all(results.map(async (r, i) => ({
        jobId: jobIds[i], status: r.status, assetId: r.assetId, downloadUrl: await dl(r.downloadUrl ?? r.assetId), error: r.error,
      }))),
      hint: pending ? 'Still generating (already paid): call vivid_job_status with each processing jobId — do NOT generate again.' : undefined,
    });
  }));

  server.registerTool('vivid_generate_video', {
    title: 'Generate video',
    description: 'Start a video generation on VIVID. Pick a model with vivid_list_models (type=video) and respect its durations / resolutions / aspect ratios. Reference images, start/end frames and audio must be public URLs' + L(' (use vivid_upload_file for local files)', '') + '.' + (openai ? ' Images showing a recognisable person are refused (feature people as saved testimonials in an image first, then animate that image); reference videos must be videos from the VIVID gallery.' : '') + ' Credits are pre-charged (credits/second × duration). Videos take 1-5 minutes: by default this returns the jobId immediately — poll with vivid_job_status. Note: a model\'s start/end frame and reference images can be mutually exclusive (e.g. Seedance 2.5): the backend resolves it and returns a warning. Reference videos (referenceVideoUrls) work on models whose vivid_list_models entry has `referenceVideos`: Seedance 2.0/2.5 bill the uploaded seconds too, Gemini Omni takes one source clip. LIP-SYNC — pick by what you start from: to fix the mouth of an EXISTING video (dubbing, a new line, a MiniMax H3 shot whose lips are off) use "lipsync-2" with referenceVideoUrls=[the video] + audioFileUrls=[the voice]: it keeps the video identical and only re-syncs the mouth, never regenerate the shot for this. For a talking or singing video from an IMAGE of a person use "omnihuman-2" (high quality, gestures and camera moves) with startFrameUrl + audioFileUrls (MP3/WAV, 4–300 s). Both bill per second of audio / source video and ignore duration; without an audio track, make the voice first with vivid_generate_voice. Talking-head models only take audio made by VIVID: for part of a track use vivid_trim_audio, never a cut made with ffmpeg / afconvert (no provenance = a real voice, refused).',
    inputSchema: {
      prompt: z.string().min(3).describe('Shot description. Describe subject, action, camera, lighting; keep camera and subject movement in separate sentences.'),
      model: z.string().describe('Video model slug, e.g. "seedance-2.5", "kling-o3", "minimax-h3", "happywan" (up to 45 s in one take, native audio; "happywan-prime" is the faster edition).'),
      duration: z.number().int().min(1).max(60).optional().describe('Seconds — must be one of the model\'s supported durations. Required for normal models; ignored by audio-driven ones (omnihuman-2, lipsync-2, infinitalk, pruna-avatar), whose length comes from the audio or the source video.'),
      aspectRatio: z.string().default('16:9'),
      resolution: z.string().optional().describe('e.g. "480p" | "720p" | "1080p" when the model supports it. Defaults to the model default (usually 720p).'),
      generateAudio: z.boolean().optional().describe('Native audio (dialogue / SFX) when the model supports it.'),
      startFrameUrl: z.string().url().optional().describe('Image-to-video first frame. Gallery images (download URLs from VIVID) work as they are.'),
      endFrameUrl: z.string().url().optional().describe('Last frame (needs startFrameUrl on most models; HappyWan accepts it alone).'),
      referenceImageUrls: z.array(z.string().url()).optional().describe('Subject / product reference images (models with "reference" support).'),
      audioFileUrls: z.array(z.string().url()).optional().describe(openai
        ? 'Audio made by VIVID only — the URLs returned by vivid_generate_voice, vivid_generate_music or vivid_trim_audio: voice for talking-head models, or reference audio where supported. Uploaded or third-party recordings are refused, so no real person\'s voice can be put in a video.'
        : 'Audio files: voice for talking-head models, or reference audio where supported.'),
      referenceVideoUrls: z.array(z.string().url()).max(10).optional().describe((openai ? 'Download URLs of videos in the VIVID gallery (vivid_list_assets type=video) — other videos are refused. ' : '') + 'Reference videos (MP4/MOV) to copy motion, rhythm or framing from. Seedance 2.0: max 3, 15 s in all. Seedance 2.5: max 3, 2–30 s each, 30 s in all, 480p or 720p only (never with start/end frame). Gemini Omni: 1 clip, first 10 s. HappyWan / HappyWan Prime: max 10, 2–45 s each, 45 s in all (never with start/end frame); refer to them in the prompt as Video1, Video2… (images Image1…, audio Audio1…). Billed seconds: see vivid_list_models.'),
      mode: z.string().optional().describe('Model mode when applicable (e.g. "std" | "pro" for Kling O3).'),
      draft: z.boolean().optional().describe('Seedance 2.5 only (models whose vivid_list_models entry has `draft`): a cheap 480p preview at the 480p rate (resolution is forced). If the shot is right, vivid_finalize_video_draft renders the SAME shot at native 1080p (not upscaled) within 7 days. Use it to try several takes before paying for 1080p.'),
      projectId: z.string().optional(),
      wait: z.boolean().default(false).describe('Block until the video is ready (polls up to timeoutSec). Prefer false + vivid_job_status for long clips.'),
      timeoutSec: z.number().int().min(30).max(900).default(420),
    },
    // spends credits, adds a new asset
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    if (openai && a.audioFileUrls?.some((u) => !isVividGeneratedAudio(client, u))) {
      return fail('audioFileUrls only takes audio made by VIVID (the url returned by vivid_generate_voice, vivid_generate_music or vivid_trim_audio). Recordings from elsewhere cannot be used: generate the voice-over with vivid_generate_voice first.');
    }
    if (openai && a.referenceVideoUrls?.some((u) => !/\/api\/assets\/[^/]+\/download$/.test(new URL(u).pathname) || !isVividMedia(client, u))) {
      return fail('referenceVideoUrls only takes videos from the VIVID gallery (the downloadUrl of a video in vivid_list_assets). Other videos cannot be used.');
    }
    const startedAt = Date.now();
    const [startFrameUrl, endFrameUrl, referenceImageUrls] = await Promise.all([
      a.startFrameUrl ? vividImage(a.startFrameUrl) : undefined,
      a.endFrameUrl ? vividImage(a.endFrameUrl) : undefined,
      vividImages(a.referenceImageUrls),
    ]);
    const { data } = await client.post<VideoGenResult>('/api/ai/generate-video', {
      prompt: a.prompt, model: a.model, requestedModel: a.model, duration: a.duration, aspectRatio: a.aspectRatio,
      resolution: a.draft ? '480p' : a.resolution, generateAudio: a.generateAudio, mode: a.mode, ...(a.draft ? { draft: true } : {}),
      startFrameUrl, endFrameUrl, referenceImageUrls, audioFileUrls: a.audioFileUrls,
      ...(a.referenceVideoUrls?.length ? { videoReferences: a.referenceVideoUrls.map((url) => ({ url })) } : {}),
      projectId: a.projectId, source: 'mcp',
    });
    if (data.requiresConfirmation) {
      return json({ requiresConfirmation: true, message: 'The backend asks for a confirmation (model incompatible with the inputs). Options:', confirmOptions: data.confirmOptions, routing: data.routing });
    }
    const base = {
      jobId: data.jobId, creditsRemaining: data.creditsRemaining, warning: data.warning,
      ...(a.draft ? { draft: true, next: `When it is ready and the shot is right: vivid_finalize_video_draft jobId=${data.jobId} (native 1080p, within 7 days).` } : {}),
    };
    if (!a.wait) {
      return json({ ...base, status: 'processing', estimatedTime: data.estimatedTime, hint: `Poll with vivid_job_status jobId=${data.jobId}.` });
    }
    const final = await pollUntilDone(
      async () => (await client.get<JobStatus>(`/api/ai/video-status/${data.jobId}`)).data,
      remaining(startedAt, a.timeoutSec), 10000,
    );
    return json({ ...base, status: final.status, assetId: final.assetId, downloadUrl: await dl(final.downloadUrl ?? final.assetId), error: final.error });
  }));

  server.registerTool('vivid_finalize_video_draft', {
    title: 'Finalize a video draft at 1080p',
    description: 'Render a Seedance 2.5 draft (made with vivid_generate_video draft=true) at native 1080p: the SAME shot — prompt, frames, duration, ratio and audio come from the draft — generated again at full resolution, not upscaled. A new video asset; the draft stays. Price: the model\'s draft.finalCreditsPerSecond in vivid_list_models × the draft\'s seconds (79 cr/s at launch). One final per draft: calling it again returns the same job without charging. Drafts expire 7 days after creation. Takes 1–5 minutes: returns the jobId by default — poll with vivid_job_status.',
    inputSchema: {
      jobId: oneId(z.string().min(1).describe('jobId of the completed draft.')),
      wait: z.boolean().default(false).describe('Block until the 1080p video is ready (polls up to timeoutSec).'),
      timeoutSec: z.number().int().min(30).max(900).default(420),
    },
    // spends credits once per draft (a repeat returns the same job), adds a new asset
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, g(async (a) => {
    const startedAt = Date.now();
    const { data } = await client.post<{ jobId: string; existing?: boolean } & Record<string, unknown>>(`/api/ai/video-draft/${encodeURIComponent(a.jobId)}/finalize`, {});
    if (!a.wait) return json({ ...data, status: 'processing', hint: `Poll with vivid_job_status jobId=${data.jobId}.` });
    const final = await pollUntilDone(
      async () => (await client.get<JobStatus>(`/api/ai/video-status/${data.jobId}`)).data,
      remaining(startedAt, a.timeoutSec), 10000,
    );
    const done = final.status === 'completed' || final.status === 'failed' || final.status === 'cancelled';
    return json({
      ...data, status: final.status, assetId: final.assetId, downloadUrl: await dl(final.downloadUrl ?? final.assetId), error: final.error,
      hint: done ? undefined : `Still rendering (already paid): poll vivid_job_status jobId=${data.jobId} — do NOT finalize again.`,
    });
  }));

  server.registerTool('vivid_job_status', {
    title: 'Job status',
    description: 'Check a generation job (image or video). For video jobs this also triggers the provider status refresh, so call it to advance a processing job. Returns status, asset id and download URL when done.',
    inputSchema: {
      jobId: oneId(z.string()),
    },
    // NOT readOnly: on a processing video job this polls the provider, and the
    // server then records the finished result (status + asset). Nothing new is
    // created or removed — the generation was already paid for and produced —
    // so it is non-destructive and idempotent. Closed world: one job of the account.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, g(async ({ jobId }) => {
    let { data: job } = await client.get<Job>(`/api/jobs/${jobId}`);
    let live: JobStatus | undefined;
    if (job.status === 'processing' || job.status === 'pending') {
      const path = job.type === 'video_ugc' ? `/api/ai/video-status/${jobId}` : `/api/ai/image-status/${jobId}`;
      try { live = (await client.get<JobStatus>(path)).data; } catch { /* fall back to the stored job */ }
      // The poll may have just finished the job: the job read above predates
      // its asset (and older APIs send no assetId in the status), so read it again.
      if (live && live.status !== job.status && !live.assetId) {
        try { job = (await client.get<Job>(`/api/jobs/${jobId}`)).data; } catch { /* keep the first read */ }
      }
    }
    const output = parseJson(job.output) ?? {};
    const status = live?.status ?? job.status;
    const assetId = live?.assetId ?? (output.assetId as string | undefined) ?? job.assets?.[0]?.id;
    return json({
      jobId: job.id, type: job.type, status, creditsUsed: job.credits_used, createdAt: when(job.created_at),
      assetId, downloadUrl: await dl(assetId),
      error: live?.error ?? (output.error as string | undefined),
      assets: job.assets?.map((x) => ({ id: x.id, type: x.type, filename: x.filename })),
    });
  }));

  server.registerTool('vivid_list_jobs', {
    title: 'List jobs',
    description: 'List recent generation jobs, newest first. Filter by type (image_gen, video_ugc, product_analysis…) or status (pending, processing, completed, failed).',
    inputSchema: {
      type: z.string().optional(),
      status: z.string().optional(),
      projectId: z.string().optional(),
      page: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(100).default(20),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async (a) => {
    const { data, pagination } = await client.get<Job[]>('/api/jobs', {
      type: a.type, status: a.status, project_id: a.projectId, page: a.page, limit: a.limit,
    });
    return json({
      pagination,
      jobs: data.map((j) => {
        const input = parseJson(j.input) ?? {};
        const output = parseJson(j.output) ?? {};
        return {
          id: j.id, type: j.type, status: j.status, creditsUsed: j.credits_used, createdAt: when(j.created_at),
          model: input.model, prompt: typeof input.prompt === 'string' ? input.prompt.slice(0, 160) : undefined,
          assetId: output.assetId ?? output.generatedAssetId, error: output.error,
        };
      }),
    });
  }));

  server.registerTool('vivid_list_assets', {
    title: 'List assets',
    description: 'Browse the account gallery: generated images/videos, uploaded products, testimonials (type: image | video | audio; category: generated | ecommerce | model | context | video …).',
    inputSchema: {
      type: z.enum(['image', 'video', 'audio']).optional(),
      category: z.string().optional(),
      favorite: z.boolean().optional(),
      projectId: z.string().optional(),
      page: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(100).default(24),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async (a) => {
    const { data, pagination } = await client.get<Asset[]>('/api/assets', {
      type: a.type, category: a.category, favorite: a.favorite ? 'true' : undefined, project_id: a.projectId,
      page: a.page, limit: a.limit,
    });
    const links = await client.downloadLinks(data.map((x) => x.id));
    return json({
      pagination,
      assets: data.map((x) => ({
        id: x.id, type: x.type, category: x.category, filename: x.filename, createdAt: when(x.created_at),
        favorite: !!x.is_favorite, public: !!x.is_public,
        downloadUrl: links.get(x.id),
        publicUrl: x.is_public && x.share_token ? client.url(`/api/public/assets/${x.share_token}`) : undefined,
        thumbUrl: abs(x.thumbUrl),
      })),
    });
  }));

  server.registerTool('vivid_get_asset', {
    title: 'Get asset',
    description: 'Metadata for one asset (type, filename, favorite/public flags, share link if public, originating job).',
    inputSchema: { assetId: oneId(z.string()) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async ({ assetId }) => {
    const { data } = await client.get<Asset>(`/api/assets/${assetId}`);
    return json({
      id: data.id, type: data.type, category: data.category, filename: data.filename, jobId: data.job_id ?? undefined,
      createdAt: when(data.created_at), favorite: !!data.is_favorite, public: !!data.is_public,
      ...(data.disclosure ? { disclosure: data.disclosure } : {}),
      downloadUrl: await dl(data.id),
      publicUrl: data.is_public && data.share_token ? client.url(`/api/public/assets/${data.share_token}`) : undefined,
    });
  }));

  if (io) {
  server.registerTool('vivid_download_asset', {
    title: 'Download asset',
    description: 'Download an asset (image / video) to a local directory and return the saved path.',
    inputSchema: {
      assetId: oneId(z.string()),
      outputDir: z.string().describe('Absolute directory path where the file will be written (created if missing).'),
      filename: z.string().optional().describe('Override the file name. The extension always follows the real content type (a PNG asked as .jpg is saved as .png): use the returned path.'),
    },
    // writes to the local filesystem and can overwrite a file
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, g(async ({ assetId, outputDir, filename }) => {
    const { data: meta } = await client.get<Asset>(`/api/assets/${assetId}`);
    const { bytes, contentType } = await client.download(`/api/assets/${assetId}/download`);
    await io!.mkdir(outputDir);
    const asked = filename ?? meta.filename ?? assetId;
    const name = fixExtension(asked, contentType);
    const path = io!.join(outputDir, name);
    await io!.writeFile(path, bytes);
    return json({
      path, bytes: bytes.byteLength, contentType,
      ...(name !== asked && filename ? { note: `Saved as ${name}: the file is ${contentType}, not what "${asked}" says.` } : {}),
      ...(meta.disclosure ? { disclosure: meta.disclosure } : {}),
    });
  }));
  }

  server.registerTool('vivid_share_asset', {
    title: 'Share / unshare asset',
    description: 'Make an asset public and get a shareable URL (no login required), or revoke sharing — revoking breaks the link for everyone who has it. Also toggles the favorite flag. Only change sharing when the user asked to. The reply carries `disclosure.notice`: relay it to the user when they share or publish AI-generated content.',
    inputSchema: {
      assetId: oneId(z.string()),
      public: z.boolean().optional().describe('true = publish and return the public URL, false = unpublish.'),
      favorite: z.boolean().optional(),
    },
    // publishes a link anyone can open, or revokes it: access revocation counts
    // as destructive (OpenAI guidelines), reversible or not
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, g(async ({ assetId, public: isPublic, favorite }) => {
    if (isPublic === undefined && favorite === undefined) return fail('Pass `public` and/or `favorite`.');
    const { data } = await client.patch<Asset>(`/api/assets/${assetId}`, {
      ...(isPublic === undefined ? {} : { is_public: isPublic }),
      ...(favorite === undefined ? {} : { is_favorite: favorite }),
    });
    return json({
      id: data.id, favorite: !!data.is_favorite, public: !!data.is_public,
      publicUrl: data.is_public && data.share_token ? client.url(`/api/public/assets/${data.share_token}`) : undefined,
      ...(data.disclosure ? { disclosure: data.disclosure } : {}),
    });
  }));

  server.registerTool('vivid_upload_file', {
    title: 'Upload file for generation',
    description: openai
      ? 'Copy a product or scene image (JPEG, PNG or WebP URL) to VIVID\'s temporary storage and get a URL to use as startFrameUrl, referenceImageUrls, objectImageUrls or contextImageUrls. Images showing a recognisable person are refused. Temporary files expire after 7 days; generated results are stored permanently in the gallery.'
      : L('Upload a local file (absolute path) or a remote URL', 'Copy a remote URL') + ' — image, video or audio — to VIVID\'s temporary storage and get a public URL to use as startFrameUrl, referenceImageUrls, objectImageUrls or audioFileUrls. Temporary files expire after 7 days; generated results are stored permanently in the gallery.' + L('', ' Files on the user\'s computer or in your own sandbox: use vivid_upload_link instead.'),
    inputSchema: {
      source: z.string().describe(L('Absolute local file path or http(s) URL.', 'http(s) URL of the file.')),
    },
    // adds a temporary file (expires after 7 days)
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async ({ source }) => {
    const { url } = await client.tempUpload(source, openai ? { personCheck: true } : {});
    // Only the URL: agents rebuilt URLs from the returned R2 key and dropped
    // the doubled "temp/tmp" as a typo → 404 and a failed job (02/12/2026).
    return json({ url, note: 'Pass this url exactly as written (the /api/temp/tmp/ path is correct).' });
  }));

  // Upload links (API routes/upload-links.ts): the hosted connector cannot
  // read the user's disk, and an agent that needs a public URL for a local
  // file must not go publish it on Drive (02/12/2026). Not on the ChatGPT
  // profile: those uploads go through the person check of vivid_upload_file.
  if (!openai) {
    type UploadLink = {
      linkId: string; uploadUrl: string; pageUrl: string; expiresAt: string; maxFiles: number; remaining: number;
      files: Array<{ name: string; url: string; contentType: string; size: number; uploadedAt: string }>;
    };
    server.registerTool('vivid_upload_link', {
      title: 'Upload link for files on the user\'s computer',
      description: 'Get files that are on the user\'s computer or in your own sandbox into VIVID when you cannot pass a path' + L(' (on this local server vivid_upload_file takes absolute paths directly; use this only for files on another machine)', '') + '. Without linkId: creates a private upload link (valid 2 hours, up to maxFiles files) and returns `uploadUrl` + `pageUrl`. Then EITHER upload from a shell — `curl -sS -T "<file>" "<uploadUrl>?name=<file name>"`, one call per file, each returns the VIVID url — OR, without a shell, give the user `pageUrl` to open and drop the files. With linkId: lists the files received so far with their `url`s, to pass (exactly as written) as startFrameUrl, referenceImageUrls, objectImageUrls, modelImageUrls, audioFileUrls… Files stay 7 days in VIVID\'s temporary storage, private to this account. Never publish the user\'s files on Drive, Dropbox or other public hosts to get a URL. No credits.',
      inputSchema: {
        linkId: z.string().regex(/^[a-f0-9]{32}$/).optional().describe('An upload link from a previous call: returns the files received so far.'),
        maxFiles: z.number().int().min(1).max(20).default(10).describe('How many files the new link accepts.'),
      },
      // creates a short-lived link; listing is read-only
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, g(async ({ linkId, maxFiles }) => {
      if (linkId) {
        const { data } = await client.get<UploadLink>(`/api/ai/upload-link/${linkId}`);
        return json({
          linkId: data.linkId, expiresAt: data.expiresAt, remaining: data.remaining,
          files: data.files.map((f) => ({ name: f.name, url: f.url, contentType: f.contentType, size: f.size })),
          ...(data.files.length ? {} : { hint: `Nothing received yet. Upload with curl -T to ${data.uploadUrl}?name=<file name>, or ask the user to open ${data.pageUrl} and drop the files, then call again.` }),
        });
      }
      const { data } = await client.post<UploadLink>('/api/ai/upload-link', { maxFiles });
      return json({
        linkId: data.linkId, uploadUrl: data.uploadUrl, pageUrl: data.pageUrl, expiresAt: data.expiresAt, maxFiles: data.maxFiles,
        shell: `curl -sS -T "<file>" "${data.uploadUrl}?name=<file name>"`,
        next: 'Each curl answers {"success":true,"data":{"url":…}}: use that url as is. If you have no shell (or it has no network), show the user pageUrl to open in their browser, then call vivid_upload_link with this linkId to get the urls.',
      });
    }));
  }

  // ── Saved references (products / testimonials) ───────────────────────────

  server.registerTool('vivid_list_references', {
    title: 'List saved products and testimonials',
    description: 'The account\'s saved PRODUCTS (from product analysis: name, category, colors, material…) and TESTIMONIALS / characters (name, gender, age, look…) with their asset ids. Use the names in vivid_generate_image `products` / `testimonials` to feature them with locked look and identity — the same as typing #Product / @Testimonial in the app. Shared public talents are included (isPublic).',
    inputSchema: {
      type: z.enum(['product', 'testimonial', 'all']).default('all'),
      projectId: z.string().optional().describe('Order the active project\'s products first.'),
      query: z.string().optional().describe('Filter by name (substring, case-insensitive).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async (a) => {
    const { data } = await client.get<MentionItem[]>('/api/assets/mentionable', { project_id: a.projectId });
    const q = a.query?.trim().toLowerCase();
    const matches = data
      .filter((m) => a.type === 'all' || m.type === a.type)
      .filter((m) => !q || m.label.toLowerCase().includes(q));
    const links = await client.downloadLinks(matches.map((m) => m.assetId));
    const items = matches
      .map((m) => ({
        type: m.type, name: m.label, assetId: m.assetId, isPublic: m.isPublic || undefined,
        downloadUrl: links.get(m.assetId),
        ...(m.metadata && Object.keys(m.metadata).length ? { metadata: m.metadata } : {}),
      }));
    return json({ count: items.length, products: items.filter((i) => i.type === 'product'), testimonials: items.filter((i) => i.type === 'testimonial') });
  }));

  server.registerTool('vivid_analyze_product', {
    title: 'Analyze a product (save as product)',
    description: 'Analyze a product from its photos: vision analysis (name, category, colors, material, finish, style, keywords) + a clean e-commerce render, saved to the account as a PRODUCT you can then feature by name in vivid_generate_image `products` (see vivid_list_references). Pass EVERY photo you have of the same product (front first, then back, sides, close-ups of details, labels, fabric) — up to 8 in one call: all of them are read together, so details visible only from one side (back closure, seams, prints, trims) are kept. Never analyze one photo when the user gave several of the same item. ' + L('Local photos over 15 MP or 15 MB (recent phones) are shrunk automatically to about 12 MP before the upload (`resized` in the result); URLs must already be within those limits. ', 'Each photo must be within 15 MP and 15 MB. ') + 'Costs 10 credits whatever the number of photos (refunded if the analysis fails) and counts once toward the plan\'s monthly analysis quota. Takes 30–90 s; waits by default. For jewelry the geometry lock may ask the app to confirm the category; the name comes from the analysis (rename in the app if needed).',
    inputSchema: {
      image: z.string().min(1).optional().describe(L(
        'Product photo: absolute local path (preferred — uploaded as multipart) or URL (JPEG/PNG/WebP, max 15 MB; some CDNs such as Pexels refuse server-side downloads → use a local path). URLs from vivid_upload_file work too. With several photos use `images` instead.',
        'Product photo URL (JPEG/PNG/WebP, max 15 MB) — a public URL or one returned by vivid_upload_file. With several photos use `images` instead.')),
      images: z.array(z.string().min(1)).max(8).optional().describe(L(
        'All the photos of the SAME product (absolute local paths or URLs, up to 8 together with `image` and `assetIds`). The first is the main view.',
        'All the photos of the SAME product (URLs, up to 8 together with `image` and `assetIds`). The first is the main view.')),
      assetId: oneId(z.string().optional().describe('Analyze a photo already in the VIVID gallery (asset id from vivid_list_assets) instead of `image`.')),
      assetIds: z.array(z.string().min(1)).max(8).optional().describe('Several gallery photos of the SAME product (asset ids). They follow `image` / `images` when both are given.'),
      jobId: oneId(z.string().optional().describe('Resume waiting on an analysis that returned status "processing" (no new analysis, no quota).')),
      description: z.string().max(1000).optional().describe('What the product is, to help the analysis (e.g. "silver bracelet with blue pearls").'),
      locale: z.enum(['it', 'en', 'es']).default('it').describe('Language of the generated name/description.'),
      wait: z.boolean().default(true),
      timeoutSec: z.number().int().min(10).max(600).default(WAIT(240)),
    },
    // free, but saves a new product on the account
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    const startedAt = Date.now();
    let started: { jobId: string; status: string; originalAssetIds?: string[] };
    let viewsSent = 0;
    const resized: Array<{ file: string; from: string; to: string }> = [];
    if (a.jobId) {
      started = { jobId: a.jobId, status: 'processing' };
    } else {
      const sources = [...new Set([a.image, ...(a.images ?? [])].filter((x): x is string => !!x))];
      const assetIds = [...new Set([a.assetId, ...(a.assetIds ?? [])].filter((x): x is string => !!x))];
      if (!sources.length && !assetIds.length) throw new Error(L('Pass `image` / `images` (local paths or URLs) or `assetId` / `assetIds`.', 'Pass `image` / `images` (URLs) or `assetId` / `assetIds`.'));
      viewsSent = sources.length + assetIds.length;
      if (viewsSent > 8) throw new Error(`At most 8 photos per analysis (got ${viewsSent}). Keep the most informative views: front, back, sides, detail close-ups.`);
      const isUrl = (x: string) => /^https?:\/\//i.test(x);
      // Local photos over 15 MP / 15 MB (phone shots) are shrunk on this
      // machine first: the API refuses them.
      const loadLocal = async (x: string) => {
        const f = await client.loadSource(x);
        if (!io?.fitImage) return f;
        const fit = io.fitImage(new Uint8Array(await f.blob.arrayBuffer()), f.contentType, f.filename);
        if (!fit.resized) return f;
        resized.push({ file: f.filename, from: fit.resized.from.join('×'), to: fit.resized.to.join('×') });
        return { blob: new Blob([fit.bytes as BlobPart], { type: fit.contentType }), filename: fit.filename, contentType: fit.contentType };
      };
      const form = new FormData();
      if (sources.length && sources.every((x) => !isUrl(x))) {
        // All local: multipart files, in order (the first is the hero).
        for (const f of await Promise.all(sources.map(loadLocal))) form.append('image', f.blob, f.filename);
      } else if (sources.length) {
        // URLs, or URLs mixed with local paths: local files go to temp storage
        // first so the order (hero first) survives. The first view keeps the
        // single `imageUrl` field the API has always read; the rest ride in
        // `imageUrls` (an API that predates them analyzes the first one only —
        // `viewsAnalyzed` below tells).
        const urls = await Promise.all(sources.map(async (x) => {
          if (isUrl(x)) return vividImage(x);
          const f = await loadLocal(x);
          const up = new FormData();
          up.append('file', f.blob, f.filename);
          if (openai) up.append('personCheck', '1');
          return (await client.post<{ url: string }>('/api/ai/temp-upload', up)).data.url;
        }));
        form.append('imageUrl', urls[0]!);
        for (const u of urls.slice(1)) form.append('imageUrls', u);
      }
      if (assetIds.length) {
        if (sources.length) for (const id of assetIds) form.append('assetIds', id);
        else { form.append('assetId', assetIds[0]!); for (const id of assetIds.slice(1)) form.append('assetIds', id); }
      }
      if (a.description) form.append('description', a.description);
      form.append('locale', a.locale);
      started = (await client.post<{ jobId: string; status: string; originalAssetIds?: string[] }>('/api/ai/analyze-image', form)).data;
    }
    const viewsAnalyzed = started.originalAssetIds?.length;
    const viewsNote = viewsSent > 1 && viewsAnalyzed !== undefined && viewsAnalyzed < viewsSent
      ? `Only ${viewsAnalyzed} of the ${viewsSent} photos reached the analysis.` : undefined;
    const resume = `Still analyzing: call vivid_analyze_product with jobId "${started.jobId}" to keep waiting — do NOT start a new analysis.`;
    const views = viewsSent ? { viewsAnalyzed: viewsAnalyzed ?? viewsSent, ...(resized.length ? { resized } : {}), ...(viewsNote ? { warning: viewsNote } : {}) } : {};
    if (!a.wait) return json({ jobId: started.jobId, status: started.status, ...views, hint: resume });
    const deadline = Date.now() + remaining(startedAt, a.timeoutSec);
    let last: AnalyzeStatus = { status: 'processing' };
    while (Date.now() < deadline) {
      await sleep(4000);
      last = (await client.get<AnalyzeStatus>(`/api/ai/analyze-status/${started.jobId}`)).data;
      if (last.status === 'completed' || last.status === 'failed') break;
    }
    const an = last.analysis ?? {};
    return json({
      jobId: started.jobId, status: last.status, error: last.error ?? undefined, ...views,
      name: an.title, productAssetId: last.generatedAssetId ?? undefined, originalAssetId: last.originalAssetId ?? undefined,
      analysis: last.analysis ? { category: an.category, description: an.description, colors: an.colors, material: an.material, finish: an.finish, style: an.style, keywords: an.keywords } : undefined,
      downloadUrl: await dl(last.generatedAssetId ?? undefined),
      hint: last.status === 'completed' && an.title ? `Use products: ["${an.title}"] in vivid_generate_image.`
        : last.status === 'failed' ? undefined : resume,
    });
  }));

  server.registerTool('vivid_create_testimonial', {
    title: 'Create a testimonial (AI model / persona)',
    description: (openai
      ? 'Create a reusable TESTIMONIAL on the account — a fictional, consistent person you can cast by name in vivid_generate_image `testimonials` (identity locked), designed from scratch with `attributes`. This tool never takes photos of a real person: testimonials of real people are created only in the VIVID web app, where the person\'s consent is collected. `attributes`'
      : 'Create a reusable TESTIMONIAL on the account — a consistent person you can cast by name in vivid_generate_image `testimonials` (identity locked). Two ways: `photos` = three photos of a REAL person (left profile, front, right profile) → composite identity. Requires `consent: true`: set it ONLY after the user has confirmed that the person pictured is them or has consented to being turned into a virtual presenter; the consent is recorded with time and IP, and photos with nudity or sexual content are refused; or `attributes` = design the person from scratch')
      + ' (gender and age required; optional ethnicity, bodyType, faceShape, nose, eyeShape, eyeColor, hairColor, hairStyle, hairTexture, skinType, skinColor, expression, distinguishingMarks… values in English as in the app, e.g. gender "Female", age "25-35", ethnicity "Mediterranean"). Costs 50 credits. Takes 1–3 minutes; waits by default and returns the assigned name (personId) and the composite asset. The name is picked automatically from a curated pool.',
    inputSchema: {
      ...notOpenai({ photos: z.object({ left: z.string(), front: z.string(), right: z.string() }).optional().describe(L('Local paths or URLs of the three views of a real person.', 'URLs of the three views of a real person.')) }),
      // openai: explicit fields — ChatGPT rejects a record (propertyNames + schema-valued additionalProperties).
      attributes: (openai ? z.object(Object.fromEntries(PERSONA_FIELDS.map((k) => [k, z.string().optional()]))) as unknown as z.ZodType<Record<string, string>> : z.record(z.string(), z.string())).optional().describe('From-scratch persona attributes (gender, age + optional ethnicity and look fields).'),
      ...notOpenai({ consent: z.boolean().optional().describe('Required with `photos`: true only once the user has confirmed the person pictured is them or has given consent. Never assume it.') }),
      locale: z.enum(['it', 'en', 'es']).default('it'),
      projectId: z.string().optional(),
      wait: z.boolean().default(true),
      timeoutSec: z.number().int().min(30).max(900).default(WAIT(300)),
      jobId: oneId(z.string().optional().describe('Resume waiting on a testimonial that returned status "processing" (no new charge).')),
    },
    // spends credits, saves a new testimonial; photo URLs make it open-world
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: !openai },
  }, g(async (a) => {
    let jobId: string;
    if (a.jobId) {
      jobId = a.jobId;
    } else if (a.photos && !openai) {
      if (a.consent !== true) {
        throw new VividApiError('Creating a testimonial from photos of a real person needs consent: true. Ask the user to confirm that the person pictured is them or has consented; if they cannot, use `attributes` to design a person instead.', 400);
      }
      const form = new FormData();
      for (const view of ['left', 'front', 'right'] as const) {
        const f = await client.loadSource(a.photos[view]);
        form.append(view, f.blob, f.filename);
      }
      form.append('locale', a.locale);
      form.append('consent', 'true');
      if (a.projectId) form.append('projectId', a.projectId);
      jobId = (await client.post<{ jobId: string }>('/api/ai/create-testimonial', form)).data.jobId;
    } else if (a.attributes) {
      for (const k of ['gender', 'age']) {
        if (!a.attributes[k]) throw new VividApiError(`attributes.${k} is required`, 400);
      }
      jobId = (await client.post<{ jobId: string }>('/api/ai/create-testimonial-scratch', { attributes: a.attributes, locale: a.locale, projectId: a.projectId })).data.jobId;
    } else {
      throw new VividApiError(openai ? 'Pass attributes {gender, age, …}' : 'Pass either photos {left, front, right} or attributes {gender, age, …}', 400);
    }
    const resume = `Still creating (already paid): call vivid_create_testimonial with jobId "${jobId}" to keep waiting — do NOT create it again.`;
    if (!a.wait) return json({ jobId, status: 'processing', hint: resume });
    const deadline = Date.now() + a.timeoutSec * 1000;
    let last: TestimonialStatus = { status: 'processing' };
    while (Date.now() < deadline) {
      await sleep(5000);
      last = (await client.get<TestimonialStatus>(`/api/ai/testimonial-status/${jobId}`)).data;
      if (last.status === 'completed' || last.status === 'failed') break;
    }
    return json({
      jobId, status: last.status, error: last.error,
      name: last.personId, testimonialAssetId: last.compositeAssetId,
      description: last.description,
      downloadUrl: await dl(last.compositeAssetId ?? undefined),
      hint: last.status === 'completed' && last.personId ? `Use testimonials: ["${last.personId}"] in vivid_generate_image.`
        : last.status === 'failed' ? undefined : resume,
    });
  }));

  // ── Voice (TTS) ──────────────────────────────────────────────────────────

  server.registerTool('vivid_list_voices', {
    title: 'List TTS voices and providers',
    description: 'List the text-to-speech providers and preset voices available on VIVID (Deepgram Aura-2, MiniMax HD presets, OmniVoice voice design, Gemini 3.1 Flash) with their credit cost. Use it before vivid_generate_voice.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async () => {
    const { data } = await client.get<Record<string, unknown>>('/api/ai/tts-voices');
    // Clone-from-reference engines are not offered over MCP (see vivid_generate_voice);
    // API paths and engine flags are not for the agent.
    const VOICE_HINT: Record<string, string> = {
      deepgram: 'a model id from deepgram[]', minimax: 'a preset id from minimax[], or the id of a voice saved in the VIVID web app',
      omnivoice: 'an English description, e.g. "female, young adult, warm"',
    };
    const providers = (Array.isArray(data.providers) ? data.providers as Array<{ id: string; label: string; credits: number; voices?: unknown }> : [])
      .filter((p) => p.id !== 'omnivoice-clone')
      .map((p) => ({ id: p.id, label: p.label, credits: p.credits, voice: Array.isArray(p.voices) ? p.voices : VOICE_HINT[p.id] }));
    return json({ providers, deepgram: data.deepgram, minimax: data.minimax, emotions: data.emotions });
  }));

  server.registerTool('vivid_generate_voice', {
    title: 'Generate voice (TTS)',
    description: 'Synthesize speech from text with a preset, designed or previously saved voice. This tool never clones a voice from an audio file or URL. Providers: "gemini" = Google Gemini 3.1 Flash presets like Kore/Puck/Zephyr/Charon/Aoede (1 credit/clip), "minimax" = MiniMax Speech 2.8 HD presets (ids from vivid_list_voices → minimax[]) or the id of a voice the account holder saved in the VIVID web app, with an optional emotion (1 credit/clip), "omnivoice" = voice designed from an English description (0.5), "deepgram" = Aura-2 presets (free). Saved voices can only be created in the VIVID web app, after the account holder confirms they own the voice, gives biometric consent and confirms they are 18+; this tool cannot create, import or modify a saved voice. Returns a public MP3 URL (7-day temp storage) and optionally downloads it.',
    inputSchema: {
      text: z.string().min(1).max(3000),
      provider: z.enum(['gemini', 'minimax', 'omnivoice', 'deepgram']).default('gemini'),
      locale: z.enum(['it', 'en', 'es']).default('it'),
      voice: z.string().optional().describe('gemini: preset name (Kore…); minimax: preset id (Italian_Narrator…) or the id of a voice the account holder saved in the VIVID web app; deepgram: model id (aura-2-livia-it…); omnivoice: voice description in English.'),
      emotion: z.enum(['neutral', 'happy', 'sad', 'angry', 'surprised', 'calm', 'whisper', 'fearful']).optional().describe('minimax only.'),
      speed: z.number().min(0.1).max(5).optional(),
      ...localOnly({ outputDir: z.string().optional().describe('Download the MP3 into this local directory.'), filename: z.string().optional() }),
    },
    // spends credits, adds a new asset
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, g(async (a) => {
    const { data } = await client.post<{ url: string; provider: string; credits: number }>('/api/ai/tts-v2', {
      provider: a.provider, text: a.text, locale: a.locale, voice: a.voice, speed: a.speed, emotion: a.emotion,
    });
    let path: string | undefined;
    if (a.outputDir && io) {
      const { bytes } = await client.download(data.url);
      await io.mkdir(a.outputDir);
      path = io.join(a.outputDir, a.filename ?? `voice_${Date.now()}.mp3`);
      await io.writeFile(path, bytes);
    }
    return json({ url: data.url, provider: data.provider, credits: data.credits, path });
  }));

  server.registerTool('vivid_list_projects', {
    title: 'List projects',
    description: 'List the account projects (brand containers) — use a project id to group generations.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async () => {
    const { data } = await client.get<Array<Record<string, unknown>>>('/api/projects');
    return json(data.map((p) => ({ id: p.id, name: p.name, brandName: p.brand_name, status: p.status, createdAt: when(p.created_at as string) })));
  }));

  // ── Music ────────────────────────────────────────────────────────────────

  type MusicTask = {
    taskId: string; status: 'processing' | 'completed' | 'failed'; provider: string; credits: number;
    requestedSeconds: number; url?: string; durationSeconds?: number; error?: string; elapsedSeconds?: number;
    alternates?: Array<{ url: string; durationSeconds: number; path?: string }>;
  };
  // Poll the async music task, then (local server only) download the file.
  const finishMusic = async (taskId: string, timeoutSec: number, outputDir?: string, filename?: string) => {
    const deadline = Date.now() + timeoutSec * 1000;
    let t = (await client.get<MusicTask>(`/api/ai/music-status/${taskId}`)).data;
    while (t.status === 'processing' && Date.now() < deadline) {
      await sleep(5000);
      t = (await client.get<MusicTask>(`/api/ai/music-status/${taskId}`)).data;
    }
    if (t.status === 'processing') {
      return json({ ...t, next: `Still rendering (songs take 1–3 minutes). Call vivid_music_status with taskId "${taskId}" in a minute — credits are charged only when the track is ready.` });
    }
    let path: string | undefined;
    if (t.status === 'completed' && t.url && outputDir && io) {
      await io.mkdir(outputDir);
      const save = async (url: string, take: number) => {
        const { bytes } = await client.download(url);
        const ext = url.endsWith('.wav') ? 'wav' : 'mp3';
        const name = filename ?? `music_${Date.now()}.${ext}`;
        const file = io.join(outputDir, take === 1 ? name : name.replace(/(\.[a-z0-9]+)?$/i, (e) => `_${take}${e}`));
        await io.writeFile(file, bytes);
        return file;
      };
      path = await save(t.url, 1);
      if (t.alternates) {
        t.alternates = await Promise.all(t.alternates.map(async (alt, i) => ({ ...alt, path: await save(alt.url, i + 2) })));
      }
    }
    return json({ ...t, path });
  };

  server.registerTool('vivid_generate_music', {
    title: 'Generate music (Suno V6, MiniMax Music 3.0)',
    description: 'Generate an original music track from a text brief (genre, mood, instruments, BPM, use). Credits are charged only when the track is ready. Providers: "suno-v6" (default, 6 credits for TWO takes of the same brief: `url` plus `alternates[]` — let the user pick) — the brief is the style; `durationSec` (10–360) is honoured within ~1–3 s for instrumentals and for vocals with `lyrics`; vocals WITHOUT lyrics let Suno write the words and choose the length (~2–3 min). Usually ready in 20–90 s. "minimax-music-3.0" (14 credits, one take) — 44.1 kHz/256 kbps MP3, instrumental or with vocals; it has NO exact length control: `durationSec` is a strong hint (30 s asked → ~2 min delivered), so trim in the editor. Lyrics accept [Verse]/[Chorus]/[Bridge] tags on both. Rendering can take up to 3 minutes: the tool waits up to `waitSec`, then returns `status: "processing"` with a `taskId` — call vivid_music_status with it to get the track. Returns a public URL (7-day temp storage) usable as an editor audio clip or video soundtrack' + L('; set outputDir to also download it.', '.'),
    inputSchema: {
      prompt: z.string().min(3).max(1500).describe('Style brief in English: genre, mood, instruments, tempo, what it accompanies.'),
      durationSec: z.number().int().min(5).max(360).default(60).describe('Target length in seconds (suno-v6: 10–360, exact for instrumentals; minimax-music-3.0: max 300, a hint only).'),
      provider: z.enum(['suno-v6', 'minimax-music-3.0']).default('suno-v6'),
      instrumental: z.boolean().default(true).describe('false = with vocals (give lyrics or let the model write them).'),
      lyrics: z.string().max(5000).optional().describe('With vocals: the lyrics, optionally with [Verse]/[Chorus]/[Bridge] tags (suno-v6 up to 5000 chars, minimax-music-3.0 up to 3000).'),
      waitSec: z.number().int().min(0).max(240).default(io ? 240 : 40).describe('How long to wait for the track before returning a taskId to poll. Hosted connectors time out after about a minute, so keep it short there.'),
      ...localOnly({ outputDir: z.string().optional().describe('Download the file into this local directory.'), filename: z.string().optional() }),
    },
    // spends credits, adds a new asset
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, g(async (a) => {
    const { data } = await client.post<{ taskId?: string; url?: string }>('/api/ai/generate-music', {
      prompt: a.prompt, duration: a.durationSec, provider: a.provider, instrumental: a.instrumental, lyrics: a.lyrics, format: 'mp3', async: true,
    });
    // An API older than async music ignores the flag and answers with the track.
    if (!data.taskId) return json({ status: 'completed', ...data });
    return finishMusic(data.taskId, a.waitSec, a.outputDir, a.filename);
  }));

  server.registerTool('vivid_music_status', {
    title: 'Music task status',
    description: 'Get the track of a vivid_generate_music call that returned status "processing". Waits up to `waitSec`; returns the public URL when ready (status "completed"), or "processing" again. Credits are charged once, when the track is ready; failed tracks are free.',
    inputSchema: {
      taskId: oneId(z.string().min(6)),
      waitSec: z.number().int().min(0).max(240).default(io ? 240 : 40),
      ...localOnly({ outputDir: z.string().optional().describe('Download the file into this local directory.'), filename: z.string().optional() }),
    },
    // polls; on completion the server stores the file and charges the reserved price once
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, g(async (a) => finishMusic(a.taskId, a.waitSec, a.outputDir, a.filename)));

  server.registerTool('vivid_list_music_providers', {
    title: 'List music providers',
    description: 'Music generation providers with credits, capabilities (exact duration, vocals, max length) and whether each is configured on the server.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async () => {
    const { data } = await client.get<{ providers: Array<Record<string, unknown>> }>('/api/ai/music-providers');
    // `via` names the upstream vendor: not for the agent.
    return json({ providers: (data.providers ?? []).map((p) => pick(p, ['id', 'label', 'credits', 'exactDuration', 'vocals', 'maxDuration', 'available', 'default'])) });
  }));

  server.registerTool('vivid_search_sounds', {
    title: 'Search Freesound (music, loops, sound effects)',
    description: 'Search the Freesound.org library for existing music, loops and sound effects (free, no credits). By default only licenses usable in commercial content are returned: CC0 (no attribution) and CC BY (credit the author — `attribution` is the line to put in the caption or credits). Results carry an MP3 preview URL (~128 kbps, fine for social video): pass it as a media `source` to vivid_create_editor_project / vivid_edit_timeline, or to vivid_analyze_audio for beats. For a track written to a brief, use vivid_generate_music instead.',
    inputSchema: {
      query: z.string().min(1).describe('Keywords, e.g. "lofi piano loop", "whoosh transition", "crowd applause".'),
      maxDurationSec: z.number().int().min(1).max(3600).default(300).describe('Longest sound to return, in seconds.'),
      includeNonCommercial: z.boolean().default(false).describe('Also return CC BY-NC sounds. Never use them in ads, product videos or any commercial content.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, g(async (a) => {
    const qs = new URLSearchParams({ q: a.query, max_duration: String(a.maxDurationSec) });
    if (!a.includeNonCommercial) qs.set('license', 'commercial');
    const { data } = await client.get<{ results: Array<Record<string, unknown>> }>(`/api/ai/music-search?${qs}`);
    const sounds = (data.results ?? []).map((r) => {
      const previews = (r.previews ?? {}) as Record<string, string>;
      const license = String(r.licenseId ?? 'other');
      const author = String(r.username ?? '');
      return {
        id: r.id,
        name: r.name,
        durationSec: typeof r.duration === 'number' ? Math.round(r.duration * 10) / 10 : r.duration,
        tags: Array.isArray(r.tags) ? r.tags.slice(0, 8) : [],
        author,
        license,
        commercialUse: license === 'cc0' || license === 'cc-by',
        attribution: license === 'cc0' ? null : `"${r.name}" by ${author} (freesound.org) — ${license.toUpperCase()}`,
        previewUrl: previews['preview-hq-mp3'] ?? previews['preview-lq-mp3'] ?? null,
        waveformUrl: ((r.images ?? {}) as Record<string, string>).waveform_m ?? null,
        pageUrl: r.url ?? `https://freesound.org/s/${r.id}/`,
      };
    });
    return json({ count: sounds.length, sounds });
  }));

  // ── Transcription / subtitles ────────────────────────────────────────────

  server.registerTool('vivid_transcribe', {
    title: 'Transcribe audio/video (word timestamps, SRT/VTT)',
    description: 'Speech-to-text with Deepgram Nova-3 (free). Input: a VIVID asset id, a public URL' + L(', or a local audio/video file (uploaded for you).', '.') + ' Returns JSON with `words[]` (raw per-word startMs/endMs — use these for voice↔subtitle alignment), readable `cues[]` (3–8 words, timing stretched for legibility) and the full `transcript`; or a ready-to-use SRT / VTT file (format=srt|vtt, granularity=cue|word), optionally written to outputPath. Languages: it, en, es. Max 100 MB.',
    inputSchema: {
      source: z.string().min(1).describe(L('Asset id (32 hex chars), http(s) URL, or local file path of the audio/video.', 'Asset id (32 hex chars) or http(s) URL of the audio/video.')),
      language: z.enum(['it', 'en', 'es']).default('it'),
      format: z.enum(['json', 'srt', 'vtt']).default('json'),
      granularity: z.enum(['cue', 'word']).default('cue').describe('srt/vtt only: one block per readable cue, or one per word (karaoke / alignment checks).'),
      ...localOnly({ outputPath: z.string().optional().describe('srt/vtt only: write the subtitle file here.') }),
    },
    // free; may upload the file and write a local subtitle file
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, g(async (a) => {
    const body: Record<string, unknown> = { locale: a.language, format: a.format, granularity: a.granularity };
    if (/^[a-f0-9]{32}$/i.test(a.source)) body.assetId = a.source;
    else if (/^https?:\/\//i.test(a.source)) body.url = a.source;
    else body.url = (await client.tempUpload(a.source)).url;

    if (a.format === 'json') {
      const { data } = await client.post<Record<string, unknown>>('/api/ai/transcribe', body);
      return json(openai ? pick(data, ['transcript', 'language', 'duration', 'words', 'cues']) : data);
    }
    const text = await client.postText('/api/ai/transcribe', body);
    if (a.outputPath && io) {
      await io.writeFile(a.outputPath, text);
      return json({ path: a.outputPath, format: a.format, granularity: a.granularity, bytes: new TextEncoder().encode(text).byteLength });
    }
    return { content: [{ type: 'text', text }] };
  }));

  // ── Local retouch + product QC ───────────────────────────────────────────

  const ASSET_ID = /^[a-f0-9]{32}$/i;
  /** assetId | URL | local path → { assetId } or { url } (uploading local files / foreign URLs). */
  async function imageRef(source: string): Promise<{ assetId?: string; url?: string }> {
    if (ASSET_ID.test(source)) return { assetId: source };
    if (openai) return { url: await vividImage(source) };
    if (/^https?:\/\//i.test(source) && source.includes('/api/temp/')) return { url: source };
    return { url: (await client.tempUpload(source)).url };
  }

  server.registerTool('vivid_retouch', {
    title: 'Retouch one object in an image (masked edit)',
    description: 'Edit ONLY one object/area of an image and leave every other pixel untouched — e.g. "the ring on the left hand" → "make it a plain yellow gold band". Say WHERE with `target` (plain text: the tool locates it with a two-pass labelled-grid vision step, ~40–60 s), or `region` {x,y,w,h} as fractions of the frame, or a `mask` image (white = edit). A square crop around the target goes to the edit model at full resolution and the original bytes are composited back outside a feathered region, so the rest of the photo is byte-identical. Models: nano-banana (default, 6 credits), seedream (4), grok (3), z-image (2, true mask inpaint — needs region or mask), flux-3.1 (12, FLUX 3.1 quality: most photographic materials and surfaces). To PLACE a product in the area pass `product` (nano-banana, seedream or flux-3.1).' + (openai ? ' Images showing a recognisable person are refused unless they come from the VIVID gallery.' : '') + ' Returns the new asset id + download URL; chain with vivid_compare_product to verify against the SKU and feed its fixPrompt back here.',
    inputSchema: {
      source: z.string().min(1).describe(L('Asset id (32 hex), VIVID temp URL, other URL or local file path of the image to edit.', 'Asset id (32 hex), VIVID temp URL or other URL of the image to edit.')),
      prompt: z.string().min(3).max(1500).describe('What the target should become. Be concrete about material, colour, shape; the tool adds the "change nothing else" constraints.'),
      target: z.string().max(300).optional().describe('Plain-text description of the object/area to edit, e.g. "the ring on the ring finger".'),
      region: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0).max(1), h: z.number().min(0).max(1) }).optional().describe('Explicit bounding box, fractions of width/height (top-left origin). Skips the locate step.'),
      mask: z.string().optional().describe(L('Mask image (white = edit, black = keep), any size: local path, URL or asset id.', 'Mask image (white = edit, black = keep), any size: URL or asset id.')),
      product: z.string().optional().describe(L('Product to PLACE in the area (a ring, a bag, a bottle…): local path, URL or asset id, ideally on a plain background. Only nano-banana, seedream and flux-3.1 take it; the prompt can then just say how to place it.', 'Product to PLACE in the area (a ring, a bag, a bottle…): URL or asset id, ideally on a plain background. Only nano-banana, seedream and flux-3.1 take it; the prompt can then just say how to place it.')),
      model: z.enum(['nano-banana', 'seedream', 'grok', 'z-image', 'flux-3.1']).default('nano-banana'),
      filename: z.string().optional().describe('Name of the new asset in the gallery.'),
      ...localOnly({ outputDir: z.string().optional().describe('Also download the result into this local directory.') }),
      ...remoteOnly({ jobId: oneId(z.string().optional().describe('Resume waiting on a retouch that returned status "processing" (no new charge).')) }),
    },
    // spends credits, adds a new asset (the original is untouched)
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    // Hosted connector: the locate + edit steps often outlast its ~1 min cut,
    // so run it on the queue and wait ~40 s; the local server stays sync.
    const startedAt = Date.now();
    const finishAsync = async (jobId: string) => {
      const r = await pollUntilDone(async () => (await client.get<JobStatus>(`/api/ai/image-status/${jobId}`)).data, remaining(startedAt, 40), 3000);
      const done = r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled';
      return json({
        jobId, status: r.status, assetId: r.assetId, downloadUrl: await dl(r.downloadUrl ?? r.assetId), error: r.error,
        hint: done ? undefined : `Still retouching (already paid): call vivid_retouch again with the same source and jobId "${jobId}" to keep waiting, or vivid_job_status — do NOT retouch again.`,
      });
    };
    if (!io && a.jobId) return finishAsync(a.jobId);
    if (!a.target && !a.region && !a.mask) throw new VividApiError('one of target, region or mask is required', 400);
    const src = await imageRef(a.source);
    const body: Record<string, unknown> = { sourceAssetId: src.assetId, sourceUrl: src.url, prompt: a.prompt, target: a.target, region: a.region, model: a.model, filename: a.filename };
    if (a.mask) {
      const m = await imageRef(a.mask);
      body.maskUrl = m.url ?? `${client.apiUrl}/api/assets/${m.assetId}/download`;
    }
    if (a.product) {
      if (a.model === 'grok' || a.model === 'z-image') throw new VividApiError(`${a.model} does not take a product: use nano-banana, seedream or flux-3.1`, 400);
      const p = await imageRef(a.product);
      body.objectUrl = p.url ?? `${client.apiUrl}/api/assets/${p.assetId}/download`;
    }
    if (!io) {
      const { data: started } = await client.post<{ jobId: string }>('/api/ai/retouch', { ...body, async: true });
      return finishAsync(started.jobId);
    }
    const { data } = await client.post<Record<string, unknown> & { assetId: string; downloadUrl: string }>('/api/ai/retouch', body);
    let path: string | undefined;
    if (a.outputDir && io) {
      const { bytes } = await client.download(data.downloadUrl);
      await io.mkdir(a.outputDir);
      path = io.join(a.outputDir, `${(a.filename ?? 'retouch').replace(/\.[a-z0-9]+$/i, '')}_${data.assetId.slice(0, 8)}.png`);
      await io.writeFile(path, bytes);
    }
    return json({ ...data, downloadUrl: await dl(data.downloadUrl ?? data.assetId), path });
  }));

  // ── Apply logo (deterministic engraving on cylindrical products) ─────────

  const box01 = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0).max(1), h: z.number().min(0).max(1) });
  server.registerTool('vivid_apply_logo', {
    title: 'Apply a logo on a product (engraving / print)',
    description: 'Put the real logo on a product in an image WITHOUT redrawing the letters: the logo shape is warped onto the product (cylinder model: bottles, thermos, cans, cups) and rendered as engraved steel (default; colour taken from the metal already in the scene), the logo\'s own colours, or a flat ink. A wrong or garbled mark in that area is removed first (`remove: auto`). Deterministic and free. Say WHERE with `region` {x,y,w,h} (fractions of the frame, the best result) or `target` (plain text, located by vision, ~20–40 s; default: the printed text on the product). Defaults fit a front view: CHECK the result and adjust `curvature` (0 flat – 80 strong wrap), `turn` (product rotated left/right), `arc`, `angle`, `size`, or a tighter `region`. Optional `refine` re-renders ONLY the material inside the exact letter shape with an AI model so it matches the scene\'s light and reflections (nano-banana 6 credits, flux-3.1 12, seedream 4); a check rejects a pass that changed the shape and keeps the free result (refine.accepted=false, still charged). Returns the new asset id + download URL; the original is untouched.',
    inputSchema: {
      source: z.string().min(1).describe(L('Asset id (32 hex), VIVID temp URL, other URL or local file path of the image.', 'Asset id (32 hex), VIVID temp URL or other URL of the image.')),
      logo: z.string().optional().describe(L('Logo to apply: local path, URL or asset id of a PNG/JPEG/WebP (transparent PNG best; no SVG). Omit for the VIVID wordmark.', 'Logo to apply: URL or asset id of a PNG/JPEG/WebP (transparent PNG best; no SVG). Omit for the VIVID wordmark.')),
      target: z.string().max(300).optional().describe('Where the logo goes, plain text, e.g. "the printed text on the thermos". Ignored when region is given.'),
      region: box01.optional().describe('Box where the logo goes, fractions of width/height (top-left origin). Skips the locate step.'),
      material: z.enum(['steel', 'logo', 'ink']).default('steel').describe('steel = laser engraving in the scene\'s metal; logo = the logo\'s own colours; ink = flat print in `ink` colour.'),
      ink: z.string().regex(/^#?[0-9a-f]{6}$/i).optional().describe('Hex colour for material "ink".'),
      metal: z.string().regex(/^#?[0-9a-f]{6}$/i).optional().describe('Force the steel colour (hex) instead of reading it from the scene.'),
      remove: z.enum(['auto', 'box', 'none']).default('auto').describe('auto = erase the old mark in the area first; box = erase everything in the box; none = draw over it.'),
      curvature: z.number().min(0).max(80).optional().describe('Wrap around the cylinder, 0 (flat) – 80.'),
      turn: z.number().min(-60).max(60).optional().describe('Product turned left/right, degrees.'),
      arc: z.number().min(-0.4).max(0.4).optional().describe('Vertical bow of the text line (camera above/below).'),
      angle: z.number().min(-30).max(30).optional().describe('Tilt, degrees.'),
      size: z.number().min(0.4).max(1.2).optional().describe('Logo width relative to the box/body, default ~0.9.'),
      refine: z.enum(['nano-banana', 'flux-3.1', 'seedream']).optional().describe('Optional paid AI material pass inside the exact letter shape.'),
      filename: z.string().optional().describe('Name of the new asset in the gallery.'),
      ...localOnly({ outputDir: z.string().optional().describe('Also download the result into this local directory.') }),
      ...remoteOnly({ jobId: oneId(z.string().optional().describe('Resume waiting on a call that returned status "processing" (no new charge).')) }),
    },
    // spends credits only with refine, adds a new asset (the original is untouched)
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    // Hosted connector: locate + AI pass can outlast its ~1 min cut, so the
    // call goes to the queue and is polled ~40 s; the local server stays sync.
    const startedAt = Date.now();
    type ApplyJob = { status: string; output?: string | Record<string, unknown> | null };
    const finishAsync = async (jobId: string) => {
      const r = await pollUntilDone(async () => {
        const { data } = await client.get<ApplyJob>(`/api/jobs/${jobId}`);
        return { jobId, status: data.status as JobStatus['status'], output: data.output } as JobStatus & { output?: ApplyJob['output'] };
      }, remaining(startedAt, 40), 3000) as JobStatus & { output?: ApplyJob['output'] };
      const out = (typeof r.output === 'string' ? (() => { try { return JSON.parse(r.output as string); } catch { return {}; } })() : r.output ?? {}) as Record<string, unknown>;
      if (r.status === 'failed') throw new VividApiError(String(out.error ?? 'apply-logo failed'), typeof out.status === 'number' ? out.status : 500);
      if (r.status === 'completed') {
        const { kind: _k, timings: _t, ...rest } = out;
        return json({ jobId, status: 'completed', ...rest, downloadUrl: await dl(rest.assetId as string | undefined) });
      }
      return json({
        jobId, status: r.status,
        hint: `Still applying the logo${a.refine ? ' (already paid)' : ''}: call vivid_apply_logo again with the same source and jobId "${jobId}" to keep waiting — do NOT start it again.`,
      });
    };
    if (!io && a.jobId) return finishAsync(a.jobId);
    if (a.material === 'ink' && !a.ink) throw new VividApiError('material "ink" needs an ink colour (hex)', 400);
    const src = await imageRef(a.source);
    const body: Record<string, unknown> = {
      sourceAssetId: src.assetId, sourceUrl: src.url, target: a.region ? undefined : a.target, region: a.region,
      material: a.material, ink: a.ink, metal: a.metal, remove: a.remove,
      curvature: a.curvature, turn: a.turn, arc: a.arc, angle: a.angle, size: a.size, refine: a.refine, filename: a.filename,
    };
    if (a.logo) {
      const l = await imageRef(a.logo);
      body.logoUrl = l.url ?? `${client.apiUrl}/api/assets/${l.assetId}/download`;
    }
    if (!io) {
      const { data: started } = await client.post<{ jobId: string }>('/api/ai/apply-logo', { ...body, async: true });
      return finishAsync(started.jobId);
    }
    const { data } = await client.post<Record<string, unknown> & { assetId: string }>('/api/ai/apply-logo', body);
    const { timings: _t, ...rest } = data;
    let path: string | undefined;
    if (a.outputDir && io) {
      const { bytes } = await client.download(`/api/assets/${data.assetId}/download`);
      await io.mkdir(a.outputDir);
      path = io.join(a.outputDir, `${(a.filename ?? 'logo').replace(/\.[a-z0-9]+$/i, '')}_${data.assetId.slice(0, 8)}.png`);
      await io.writeFile(path, bytes);
    }
    return json({ ...rest, downloadUrl: await dl(data.assetId), path });
  }));

  // ── Upscale ──────────────────────────────────────────────────────────────

  server.registerTool('vivid_upscale_image', {
    title: 'Upscale an image (Fedele / Nitido / Editoriale)',
    description: 'Enlarge an image 2× or 4× into a NEW asset (the original is untouched). Modes: `faithful` (Bria, 4 credits — never redraws, best for products and text), `sharp` (Crystal, creativity 0, 5 or 20 credits by size — crisper, may sharpen fine detail a little), `editorial` (Clarity Pro, 2.5 credits per output megapixel — the most detail, may reinterpret textures; for moodboards and fashion, not for SKU-exact products). A quality gate checks product fidelity and real sharpness before saving: when it fails nothing is saved or charged. Call with `quote: true` first to see output size and credits of every mode without spending anything. Note: on tiny worn pavé stones (a few pixels each) every model reinvents the stones — check jewellery close-ups with vivid_compare_product. GIF and SVG cannot be upscaled.',
    inputSchema: {
      source: z.string().min(1).describe(L('Asset id (32 hex), VIVID URL, other URL or local file path of the image.', 'Asset id (32 hex), VIVID URL or other URL of the image.')),
      mode: z.enum(['faithful', 'sharp', 'editorial']).default('faithful'),
      scale: z.number().int().min(2).max(4).default(2).describe('2 or 4 (×).'),
      quote: z.boolean().default(false).describe('Only return sizes and credits for every mode × scale (free, nothing is saved).'),
      productBox: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0).max(1), h: z.number().min(0).max(1) }).optional()
        .describe('Where the product is, fractions of width/height: the fidelity gate measures that region strictly.'),
      filename: z.string().optional().describe('Name of the new asset in the gallery.'),
      ...localOnly({ outputDir: z.string().optional().describe('Also download the result into this local directory.') }),
    },
    // spends credits (unless quote), adds a new asset
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    if (a.scale !== 2 && a.scale !== 4) throw new VividApiError('scale must be 2 or 4', 400);
    const src = await imageRef(a.source);
    const imageUrl = src.url ?? `${client.apiUrl}/api/assets/${src.assetId}/download`;
    if (a.quote) {
      const { bytes } = await client.download(src.url ?? `/api/assets/${src.assetId}/download`);
      const dims = readImageDimensions(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      if (!dims) throw new VividApiError('cannot read the image size (JPEG, PNG or WebP only)', 400);
      const { data } = await client.post<Record<string, unknown>>('/api/ai/upscale/quote', { width: dims.width, height: dims.height });
      return json(data);
    }
    const { data } = await client.post<{ assetId: string } & Record<string, unknown>>('/api/ai/upscale', {
      imageUrl, sourceAssetId: src.assetId, mode: a.mode, scale: a.scale, productBox: a.productBox, filename: a.filename,
    });
    const downloadUrl = await dl(data.assetId);
    let path: string | undefined;
    if (a.outputDir && io) {
      const { bytes } = await client.download(`/api/assets/${data.assetId}/download`);
      await io.mkdir(a.outputDir);
      path = io.join(a.outputDir, `${(a.filename ?? 'upscale').replace(/\.[a-z0-9]+$/i, '')}_${data.assetId.slice(0, 8)}.png`);
      await io.writeFile(path, bytes);
    }
    const out = openai ? pick(data, ['assetId', 'mode', 'creditsCost', 'width', 'height', 'factor', 'fallbackFrom']) : data;
    return json({ ...out, downloadUrl, path });
  }));

  /** Video source → { assetId } or { url } the upscale endpoint accepts (own asset or /api/temp/ upload). */
  async function videoRef(source: string): Promise<{ assetId?: string; url?: string }> {
    if (ASSET_ID.test(source)) return { assetId: source };
    const own = /\/api\/assets\/([a-f0-9]{32})\//i.exec(source);
    if (own && isVividMedia(client, source)) return { assetId: own[1] };
    // A VIVID temp upload: the API checks it belongs to this account.
    if (!openai && /^https?:\/\//i.test(source) && new URL(source).origin === new URL(client.apiUrl).origin && source.includes('/api/temp/tmp/')) return { url: source };
    if (openai) throw new VividApiError('source must be a video from the VIVID gallery (its asset id or downloadUrl from vivid_list_assets type=video)', 400);
    return { url: (await client.tempUpload(source)).url };
  }

  server.registerTool('vivid_upscale_video', {
    title: 'Upscale a video (faithful / sharp)',
    description: 'Enlarge a video into a NEW video asset (the original is untouched). Modes: `faithful` (default — FLUX Video Upscale at creativity 0: keeps the product exactly as it is, softer; max 20 s, output 1080p or 2K, ~7 credits per output megapixel per second ≈ 14.5 cr/s at 1080p 9:16) or `sharp` (much crisper and ~10× cheaper, but reinterprets small detail such as stones, engravings or scenes inside glass; 1080p up to 60 s at 1.5 cr/s, 2K up to 30 s at 3 cr/s, 4K up to 20 s at 6 cr/s). Use faithful for jewellery and product close-ups, sharp for fashion, people and environments. Max 50 MB, MP4/MOV. Call with `quote: true` first: it returns every mode × resolution with exact credits and output size, or why an option is not available (e.g. a 28 s clip cannot go faithful). Credits are reserved at start and refunded if the provider fails. Takes 1–6 minutes: by default returns the jobId — poll with vivid_job_status.',
    inputSchema: {
      source: z.string().min(1).describe(openai
        ? 'Asset id (32 hex) or downloadUrl of a video in the VIVID gallery.'
        : L('Asset id (32 hex), VIVID URL, other URL or local file path of the video (uploaded for you).', 'Asset id (32 hex), VIVID URL or other URL of the video.')),
      mode: z.enum(['faithful', 'sharp']).default('faithful'),
      resolution: z.enum(['1080p', '2k', '4k']).default('1080p').describe('Target. faithful: 1080p or 2k. sharp: 1080p, 2k or 4k.'),
      quote: z.boolean().default(false).describe('Only return the options with credits and output size (free, nothing starts).'),
      projectId: z.string().optional(),
      wait: z.boolean().default(false).describe('Block until the video is ready (polls up to timeoutSec).'),
      timeoutSec: z.number().int().min(30).max(900).default(420),
      ...localOnly({ outputDir: z.string().optional().describe('With wait: also download the result into this local directory.') }),
    },
    // spends credits (unless quote), adds a new asset
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    const startedAt = Date.now();
    const src = await videoRef(a.source);
    if (a.quote) {
      const { data } = await client.post<Record<string, unknown>>('/api/ai/upscale-video/quote', src);
      return json(data);
    }
    const { data } = await client.post<{ jobId: string } & Record<string, unknown>>('/api/ai/upscale-video', {
      ...src, mode: a.mode, resolution: a.resolution, projectId: a.projectId,
    });
    if (!a.wait) {
      return json({ ...data, status: 'processing', hint: `Poll with vivid_job_status jobId=${data.jobId}.` });
    }
    const final = await pollUntilDone(
      async () => (await client.get<JobStatus>(`/api/ai/video-status/${data.jobId}`)).data,
      remaining(startedAt, a.timeoutSec), 10000,
    );
    let path: string | undefined;
    if (final.status === 'completed' && final.assetId && a.outputDir && io) {
      const { bytes } = await client.download(`/api/assets/${final.assetId}/download`);
      await io.mkdir(a.outputDir);
      path = io.join(a.outputDir, `upscale_${a.mode}_${a.resolution}_${final.assetId.slice(0, 8)}.mp4`);
      await io.writeFile(path, bytes);
    }
    const done = final.status === 'completed' || final.status === 'failed' || final.status === 'cancelled';
    return json({
      ...data, status: final.status, assetId: final.assetId, downloadUrl: await dl(final.downloadUrl ?? final.assetId), error: final.error, path,
      hint: done ? undefined : `Still upscaling (already paid): poll vivid_job_status jobId=${data.jobId} — do NOT start it again.`,
    });
  }));

  server.registerTool('vivid_compare_product', {
    title: 'Compare a render with the SKU reference (visual QC)',
    description: 'Visual quality control: checks that the product in a generated/retouched image matches the real product photo (SKU card). Vision LLM compares shape, proportions, materials/finish, colours, stones/elements, logos, hardware — product only, background ignored. Returns match 0–1, verdict pass|review|fail, a list of differences with severity, a summary and a `fixPrompt` you can pass straight to vivid_retouch. 1 credit per call (a retry is charged again), ~15–25 s.',
    inputSchema: {
      candidate: z.string().min(1).describe(L('Image to check: asset id, URL or local path.', 'Image to check: asset id or URL.')),
      reference: z.string().min(1).describe(L('SKU / real product photo: asset id, URL or local path.', 'SKU / real product photo: asset id or URL.')),
      skuDescription: z.string().max(2000).optional().describe('SKU notes: material, stone, colour, size… anything the reference photo does not show.'),
      focus: z.string().max(300).optional().describe('Which object to compare when the candidate shows several, e.g. "the ring on the hand".'),
      language: z.enum(['it', 'en', 'es']).default('it').describe('Language of the summary.'),
    },
    // Not readOnly and not idempotent: every check costs 1 credit.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    const [cand, ref] = await Promise.all([imageRef(a.candidate), imageRef(a.reference)]);
    const { data } = await client.post<Record<string, unknown>>('/api/ai/compare-product', {
      candidateAssetId: cand.assetId, candidateUrl: cand.url, referenceAssetId: ref.assetId, referenceUrl: ref.url,
      skuDescription: a.skuDescription, focus: a.focus, lang: a.language,
    });
    return json(openai ? pick(data, ['productVisible', 'match', 'verdict', 'differences', 'summary', 'fixPrompt', 'placement', 'credits']) : data);
  }));

  // ── Product reference sheet ──────────────────────────────────────────────

  type SheetPanel = { assetId: string | null; thumbUrl?: string };
  type SheetState = {
    sheet: null | {
      id: string; jobId: string | null; status: 'processing' | 'ready' | 'failed'; category: string | null; attempts: number;
      creditsCharged: number; free: boolean; error: string | null; step: string | null; message: string | null;
      gridAssetId: string | null; panels: Record<'front' | 'view2' | 'view3' | 'worn', SheetPanel>;
      qc: Array<{ panel: string; match: number; verdict: string }> | null; createdAt: string; updatedAt: string;
    };
    offer: { credits: number; free: boolean };
  };
  // Signed links instead of the app's thumb URLs; the sheet stays as the API returns it otherwise.
  const sheetOut = async (s: SheetState, extra: Record<string, unknown> = {}) => {
    if (!s.sheet) return json({ sheet: null, offer: s.offer, ...extra });
    const { panels, ...rest } = s.sheet;
    const out: Record<string, unknown> = { ...rest };
    if (openai) { delete out.createdAt; delete out.updatedAt; delete out.jobId; }
    if (rest.status === 'ready') {
      const ids = [rest.gridAssetId, ...Object.values(panels).map((p) => p.assetId)].filter((id): id is string => !!id);
      const links = await client.downloadLinks(ids);
      out.gridDownloadUrl = rest.gridAssetId ? links.get(rest.gridAssetId) : undefined;
      out.panels = Object.fromEntries(Object.entries(panels).map(([k, p]) => [k, { assetId: p.assetId, downloadUrl: p.assetId ? links.get(p.assetId) : undefined }]));
    }
    return json({ sheet: out, offer: s.offer, ...extra });
  };

  const productIdOf = async (product: string, projectId?: string) =>
    ASSET_ID.test(product) ? product : (await resolveReferences(client, 'product', [product], projectId))[0]!;
  /** Read the sheet, waiting up to waitSec while it is being made. */
  const awaitSheet = async (productId: string, waitSec: number, extra: Record<string, unknown> = {}) => {
    const path = `/api/products/${productId}/sheet`;
    const deadline = Date.now() + waitSec * 1000;
    let s = (await client.get<SheetState>(path)).data;
    while (s.sheet?.status === 'processing' && Date.now() < deadline) {
      await sleep(5000);
      s = (await client.get<SheetState>(path)).data;
    }
    const next = s.sheet?.status === 'processing'
      ? { next: `Still working (step: ${s.sheet.step ?? 'reading'}). Call vivid_product_sheet with the same product in a minute.` }
      : !s.sheet ? { next: `No sheet yet. vivid_create_product_sheet starts one (${s.offer.free ? 'free' : `${s.offer.credits} credits`}).` } : {};
    return sheetOut(s, { productAssetId: productId, ...extra, ...next });
  };
  const SHEET_ABOUT = 'The reference sheet of a saved product is a 2×2 grid (front, two category-specific angles, worn/in use) drawn by Nano Banana 2.1 from the product photos; every panel is checked against the real photo with the same vision QC as vivid_compare_product.';

  server.registerTool('vivid_product_sheet', {
    title: 'Read a product reference sheet',
    description: `${SHEET_ABOUT} This tool only reads: it returns the current sheet (four panels and the grid with download links, the QC scores, or the failure message) and what a new one would cost, and waits up to \`waitSec\` while one is being made. Free. To make a new sheet use vivid_create_product_sheet.`,
    inputSchema: {
      product: z.string().min(1).describe('Saved product by name (as in vivid_list_references) or asset id.'),
      waitSec: z.number().int().min(0).max(240).default(io ? 200 : 40).describe('How long to wait for a sheet that is being made. Hosted connectors time out after about a minute, so keep it short there.'),
      projectId: z.string().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async (a) => awaitSheet(await productIdOf(a.product, a.projectId), a.waitSec)));

  server.registerTool('vivid_create_product_sheet', {
    title: 'Create a product reference sheet (4 views + QC)',
    description: `${SHEET_ABOUT} Starts a new sheet: 13 credits, or free for the first sheet of a free account (vivid_product_sheet shows the price first, for free). One failed check is regenerated for free, a second failure refunds everything. Takes 1–3 minutes: waits up to \`waitSec\`, then poll with vivid_product_sheet. If a sheet for the product is already being made, it waits for that one and charges nothing. Angles the photos do not show are reconstructed: pass an extra photo of the side/back in \`extraPhotos\` for a faithful sheet.`,
    inputSchema: {
      product: z.string().min(1).describe('Saved product by name (as in vivid_list_references) or asset id.'),
      extraPhotos: z.array(z.string()).max(3).optional().describe('More photos of the same product (side, back, detail) as saved products by name or image asset ids of the account.'),
      language: z.enum(['it', 'en', 'es']).default('it').describe('Language of the failure message.'),
      waitSec: z.number().int().min(0).max(240).default(io ? 200 : 40).describe('How long to wait for the sheet. Hosted connectors time out after about a minute, so keep it short there.'),
      projectId: z.string().optional(),
    },
    // spends credits, adds the sheet's assets
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, g(async (a) => {
    const productId = await productIdOf(a.product, a.projectId);
    const extras = a.extraPhotos?.length ? await Promise.all(a.extraPhotos.map((p) => productIdOf(p, a.projectId))) : undefined;
    let started: Record<string, unknown>;
    try {
      const { data } = await client.post<{ sheetId: string; jobId: string; credits: number; free: boolean }>(`/api/products/${productId}/sheet`, { locale: a.language, extraAssetIds: extras });
      started = { started: { credits: data.credits, free: data.free } };
    } catch (err) {
      // One sheet at a time per product: wait for the running one instead of failing.
      if (!(err instanceof VividApiError && err.code === 'SHEET_IN_PROGRESS')) throw err;
      started = { started: false, note: 'A sheet for this product was already being made: waiting for that one (nothing charged).' };
    }
    return awaitSheet(productId, a.waitSec, started);
  }));

  // ── Video editor: projects + render queue ────────────────────────────────

  server.registerTool('vivid_list_editor_projects', {
    title: 'List video editor projects',
    description: 'List the saved video-editor projects (timelines) of the account. Use the id with vivid_render_project.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).default(30),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async ({ limit }) => {
    const { data } = await client.get<Asset[]>('/api/assets', { type: 'script', limit });
    return json(data.map((a) => ({
      id: a.id, name: a.filename.replace(/\.json$/, ''), createdAt: when(a.created_at),
      editUrl: `${client.apiUrl.includes('vividoai') ? 'https://vividai.tv' : client.apiUrl}/tools/editor?project=${a.id}`,
    })));
  }));

  // ── Video editor: timeline editing (vivid-editor-core, headless) ────────

  const COMMANDS_DOC = `Commands are the same editing operations as the VIVID editor: [{ "type", "payload" }], one typed payload per type.
Timeline: ADD_CLIP {assetId, canvasObject?{x,y,w,h,rotation,opacity,blendMode}} (places the whole asset at the first free gap of a matching track; then trim it with UPDATE_CLIP) · UPDATE_CLIP {id, startMs?, durationMs?, sourceOffsetMs?, playbackRate?, volume?, opacity?} · REMOVE_CLIP {id} · SPLIT_CLIP {clipId, splitAtMs} · DUPLICATE_CLIP {id} · DETACH_AUDIO {clipId} · ADD_TRACK {type:'visual'|'audio'} · CUT_TO_BEAT {audioClipId (an AUDIO clip id in the timeline), beatInterval (1–32: beats or peaks between cuts; 4 = one cut per bar), grid?: 'beats' (constant BPM grid, default) | 'peaks' (detected hits/accents — right for cuts "sui picchi", drops, voice, music without a steady tempo), minStrength? (grid peaks: 0–1, keep only hits ≥ it), mode?: 'redistribute' (default: re-slice all visual clips in order to fill the music) | 'snap' (only nudge existing edges), syncClips?: 'all' | [clipIds]} — the audio is analysed on the server automatically (free); to plan cuts by hand call vivid_analyze_audio and use its beats/peaks (ms) as UPDATE_CLIP boundaries.
Look: SET_TRANSITION {clipId, edge:'in'|'out', type:'dissolve'|'fade-black' (visual) | 'crossfade'|'fade-in'|'fade-out' (audio), durationMs} · SET_CLIP_ANIMATION {clipId, phase:'in'|'out', type:'fade'|'slide-up'|'slide-down'|'zoom-in'|'zoom-out'|'zoom-pan'|'spin'|'blur-reveal', durationMs} · SET_CINEMATIC_LOOK {look} · SET_CANVAS_PRESET {id,label,width,height} (crop/reframe: landscape 1280x720, landscape-fhd 1920x1080, portrait 720x1280, portrait-fhd 1080x1920, square 1080x1080, social 864x1080) · UPDATE_CANVAS_OBJECT {id, x?, y?, w?, h?, rotation?, blendMode?}.
Text: ADD_TEXT {text, startMs, endMs, x (0-1), y (0-1), fontFamily?, fontSize?, color?, animation?, fill?} · UPDATE_TEXT {id, ...} · REMOVE_TEXT {id}. fill = animated gradient on the glyphs: {type:'gradient', colors:['#ff6ec4','#7873f5','#4ade80','#facc15'], angle: 100, animate:'shift'|'none', speed?: periods/s (0.35)} — presets: iridescent, sunset, ocean, gold, candy (same colors as the in-app Fill picker).
Subtitles (CapCut-style word-level captions): SET_SUBTITLES {cues:[{text, startMs, endMs, words?:[{word,startMs,endMs}]}] | null, templateId?:'outline-reveal'|'ugc-pop'|'karaoke-marker'|'cinematic-fade'|'neon-cyberpunk'|'playful-wiggle', position? (0 top – 100 bottom), styleOverrides?:{fontSize,color,highlightColor,…}, layout?:{x,y,scale,maxWidthPct,rotation}}. Get cues from vivid_transcribe (its cues[] carry per-word timing) on the voice/video asset; words are synthesized evenly when omitted.
Keyframes & effects (v2): SET_ANIMATIONS {objectId, objectType:'canvas'|'text', animations:{x|y|scale|rotation|opacity|blur|...: {keyframes:[{t (ms), v, easing?}]}}} · SET_OBJECT_ANIMATION · ADD_EFFECT {objectId, objectType, effect:{type:'blur'|'vignette'|'colorGrade'|'grain'|'glitch'|'chromaticAberration'|'pixelate', ...}, replace?} · REMOVE_EFFECT {objectId, objectType, effectType} · SET_EFFECT_KEYFRAMES {objectId, objectType, effectType, param, keyframes:[{t (ms FROM THE CLIP START — not the timeline), v, easing? 'linear'|'easeInCubic'|'easeOutCubic'|'easeInOutCubic' (default)|'easeOutBack'|'easeOutElastic'|'easeOutBounce'|[x1,y1,x2,y2] bezier}] | null} — animates one value of an effect already on the object (ADD_EFFECT first, same batch is fine): cameraShake.intensity|speed, motionBlur.intensity, flash.intensity|decayMs, zoomBlur.amount|centerX|centerY, lightLeak.intensity|speed|hue, blur.amount, vignette.intensity|size, colorGrade.brightness|contrast|saturation|hue, grain/glitch/chromaticAberration/pixelate values. Use it for anything that changes over time (a shake that builds up, a leak that fades in).
Motion & light effects (canvas objects only): {type:'motionBlur', intensity 0–1 (shutter = intensity × 2 frames; blurs the clip's OWN movement — keyframes, intro/outro, shake, beat pump — not motion inside the footage, so pair it with SET_ANIMATIONS or SET_CLIP_ANIMATION), samples? 2–32} · {type:'cameraShake', intensity 0–1 (1 = ±3% of the short side, ±2°), speed? Hz 0.5–20 (6), seed?} · {type:'flash', intensity 0–1, color? '#rrggbb' (white), everyBeats? 1–16, bpm? (used only when the project has no analysed music), decayMs? 30–2000 (150)} · {type:'zoomBlur', amount 0–1, centerX? centerY? 0–1} · {type:'lightLeak', intensity 0–1, speed? 0.1–4, hue? 0–360 (25 = warm)}.
Effect recipes (one style across the edit, preferred over hand-written effects/keyframes): APPLY_EFFECT_RECIPE {recipe:'beat-flash' (flash pinned to the music's real beats — the audio is analysed on the server automatically, like CUT_TO_BEAT) | 'punch-in' (scale pop + motion blur on every cut) | 'whip' (fast slide-in from alternating sides + motion blur on every cut) | 'handheld' (subtle shake) | 'light-leak' | 'clear' (removes what recipes added), intensity? 0–1 (0.6), clipIds? (default all visual clips), everyBeats? (beat-flash), color? (beat-flash), audioClipId? (beat-flash)} — its keyframes sit on the timeline, so send it AFTER CUT_TO_BEAT or anything that moves clips. · SET_MASK {objectId, mask:{type:'rect'|'circle'|'reveal'|'clipPath'|'none', ...}} · ADD_AUDIO_REACTIVE.
Speed: UPDATE_CLIP.playbackRate is constant per clip; SET_SPEED_RAMP {clipId, preset:'speed-up'|'slow-down'|'slow-mo-hit'|'punch-in'|'ease-in-out'|'none'} or {clipId, keyframes:[{t (ms from clip start on the timeline), v (rate 0.1–8)}]} gives a variable speed (linear between keyframes; the clip keeps its timeline duration unless the source runs out, then it is shortened). Ids: read them from vivid_get_editor_project or from "created" in the previous result; a batch is applied one command at a time, so a later command can use a clip created earlier in the same batch.`;

  const mediaSchema = z.object({
    source: z.string().min(1).describe(L('VIVID asset id (32 hex), URL or local file path (uploaded as editor media).', 'VIVID asset id (32 hex) or URL (uploaded as editor media).')),
    name: z.string().optional(),
    durationMs: z.number().int().positive().optional().describe('Supply when the API does not know it (uploaded videos); otherwise it is read from the asset/job or probed.'),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    localId: z.string().optional().describe('Id to use inside the project (defaults to the asset id). Reference it in ADD_CLIP.assetId.'),
  });
  // The closed list of editor operations, each with a typed payload
  // (commands-schema.ts): no generic executor.
  // Commands that read the music's beat grid: CUT_TO_BEAT and the beat-flash recipe.
  // openai profile: ChatGPT rejects the full typed union, so it gets a flat
  // {type, payload} list and the handler validates against commandSchema.
  const commandsInput = openai ? flatCommandsSchema : commandsSchema;
  const commandsOf = (c: unknown) => (openai && c !== undefined ? parseCommands(c) : c as z.output<typeof commandsSchema> | undefined);
  const needsBeatAnalysis = (commands: Array<{ type: string; payload?: unknown }> | undefined) => !!commands?.some((c) =>
    c.type === 'CUT_TO_BEAT' || (c.type === 'APPLY_EFFECT_RECIPE' && (c.payload as { recipe?: string } | undefined)?.recipe === 'beat-flash'));

  server.registerTool('vivid_analyze_audio', {
    title: 'Analyze audio: tempo (BPM) and peaks',
    description: 'Tempo and transient analysis of a music / voice file, computed on the VIVID server (free, cached per asset). Returns bpm, firstBeatMs, the beat grid (beats[] / downbeats[] in ms from the start of the file, constant tempo) and peaks[] — the detected hits/accents/drops ({ms, strength 0–1}). Use beats for metronomic cuts and peaks for cuts on what the ear hears (dynamic montage, "tagli sui picchi"): pass them as clip boundaries (UPDATE_CLIP startMs/durationMs) or let CUT_TO_BEAT do it (grid beats|peaks). Input: VIVID asset id' + L(', public URL or local file (uploaded for you)', ' or public URL') + '. MP3 or WAV only. First 90 s analysed by default.',
    inputSchema: {
      source: z.string().min(1).describe(L('Asset id (32 hex chars), http(s) URL, or local MP3/WAV path.', 'Asset id (32 hex chars) or http(s) URL of an MP3/WAV.')),
      mode: z.enum(['bpm', 'peaks', 'both']).default('both'),
      bpmHint: z.number().min(40).max(240).optional().describe('Known tempo; fixes half/double-tempo detections. A "128 BPM" in the file name is picked up automatically.'),
      minGapMs: z.number().int().min(50).max(5000).optional().describe('Minimum distance between two peaks (default 250 ms). Raise it (600–1500) for fewer, bigger accents.'),
      sensitivity: z.number().min(0).max(1).optional().describe('0 = only the strongest hits … 1 = every small transient (default 0.5).'),
      maxSeconds: z.number().int().min(5).max(180).optional().describe('Seconds analysed from the start (default 90).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, g(async (a) => {
    const body: Record<string, unknown> = { mode: a.mode, bpmHint: a.bpmHint, minGapMs: a.minGapMs, sensitivity: a.sensitivity, maxSeconds: a.maxSeconds };
    if (/^[a-f0-9]{32}$/i.test(a.source)) body.assetId = a.source;
    else if (/^https?:\/\//i.test(a.source)) body.url = a.source;
    else { body.url = (await client.tempUpload(a.source)).url; body.name = a.source.split(/[\\/]/).pop(); }
    const { data } = await client.post<Record<string, unknown>>('/api/ai/audio-analysis', body);
    const peaks = data.peaks as Array<{ ms: number; strength: number }> | undefined;
    return json({ ...data, strongPeaks: peaks?.filter((p) => p.strength >= 0.6).map((p) => p.ms),
      hint: 'beats/peaks are ms from the start of the FILE; on the timeline add the audio clip startMs and subtract its sourceOffsetMs.' });
  }));

  server.registerTool('vivid_trim_audio', {
    title: 'Cut an excerpt of an audio file',
    description: 'Cut [start, end) seconds out of a music or voice file on the VIVID server (free) and get a WAV url to pass as audioFileUrls to vivid_generate_video. ALWAYS use this instead of cutting audio yourself (ffmpeg, afconvert, the editor) when the excerpt goes to a talking-head model (omnihuman-2, lipsync-2, infinitalk, pruna-avatar): those models only take audio made by VIVID, and a file cut outside VIVID has no provenance, so it counts as a real person\'s voice and is refused. Cut here, an excerpt of a vivid_generate_music track or a catalogue voice keeps its provenance (voiceOrigin "synthetic"); an excerpt of an upload or a recording stays "real". Source: the url returned by vivid_generate_music / vivid_generate_voice, a VIVID audio asset id' + L(', or a local MP3/WAV (uploaded first: it will be "real")', '') + '. MP3 or WAV, max 120 s per excerpt, ending within the first 240 s. The url lasts 7 days.',
    inputSchema: {
      source: z.string().min(1).describe(L('VIVID audio url (vivid_generate_music / vivid_generate_voice), audio asset id (32 hex), or local MP3/WAV path.', 'VIVID audio url (vivid_generate_music / vivid_generate_voice) or audio asset id (32 hex).')),
      start: z.number().min(0).max(240).describe('Start of the excerpt, seconds from the start of the file.'),
      end: z.number().min(0).max(240).describe('End of the excerpt, seconds from the start of the file (max 120 s after start).'),
    },
    // writes a new temp file; same input, same excerpt
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, g(async (a) => {
    if (a.end <= a.start) return fail('end must be after start.');
    if (a.end - a.start > 120) return fail('At most 120 s per excerpt.');
    const body: Record<string, unknown> = { start: a.start, end: a.end };
    if (/^[a-f0-9]{32}$/i.test(a.source)) body.assetId = a.source;
    else if (/^https?:\/\//i.test(a.source)) body.url = a.source;
    else if (io) body.url = (await client.tempUpload(a.source)).url;
    else return fail('source must be a VIVID audio url or an audio asset id.');
    const { data } = await client.post<{ url: string; durationSeconds: number; sampleRate: number; channels: number; voiceOrigin: 'synthetic' | 'real' }>('/api/ai/audio-trim', body);
    return json({
      ...data,
      hint: data.voiceOrigin === 'synthetic'
        ? 'VIVID audio: pass url in audioFileUrls (omnihuman-2 / lipsync-2 accept it).'
        : 'Not VIVID audio (an upload or a recording): talking-head models will refuse it as a real voice. Cut a vivid_generate_music / vivid_generate_voice track instead.',
    });
  }));

  async function addMedia(editor: { store: { getState: () => { addAsset: (a: import('vivid-editor-core').AssetClip) => void; assetLibrary: Array<{ id: string }> } } }, media: MediaImport[] | undefined) {
    const added: Array<{ id: string; name: string; mediaType: string; durationMs: number }> = [];
    for (const m of media ?? []) {
      const clip = await importMedia(client, m);
      if (editor.store.getState().assetLibrary.some((a) => a.id === clip.id)) continue;
      editor.store.getState().addAsset(clip);
      added.push({ id: clip.id, name: clip.name, mediaType: clip.mediaType, durationMs: clip.durationMs });
    }
    return added;
  }

  server.registerTool('vivid_get_editor_project', {
    title: 'Read a video editor project (timeline)',
    description: 'Load a saved editor project and return its timeline: canvas preset, tracks, media library (assets with local ids), clips (id, track, start/duration/source offset, speed, transitions, animations), canvas objects (position/size/rotation, effects, masks) and text overlays. Use the ids in vivid_edit_timeline.' + (openai ? '' : ' Pass raw=true to get the full project JSON instead.'),
    inputSchema: {
      projectAssetId: z.string().min(1).describe('Id from vivid_list_editor_projects.'),
      ...notOpenai({ raw: z.boolean().default(false) }),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async (a) => {
    const { raw, editor } = await loadProject(client, a.projectAssetId);
    if (a.raw) return json(raw);
    return json(summarize(editor.store.getState(), { projectAssetId: a.projectAssetId, editUrl: editUrlFor(client, a.projectAssetId), missingAssets: editor.missingAssets, subtitles: subtitlesOf(editor) }));
  }));

  server.registerTool('vivid_create_editor_project', {
    title: 'Create a video editor project',
    description: `Create a new editor project (timeline) on the account: pick a canvas preset, import media (VIVID assets, URLs${io ? ' or local files' : ''}), optionally apply an initial batch of commands, and save. Returns the project id (use it with vivid_edit_timeline / vivid_render_project) and the timeline summary. Media added here is available to ADD_CLIP by its local id (= asset id unless localId is given).\n${COMMANDS_DOC}`,
    inputSchema: {
      name: z.string().min(1).max(120),
      canvasPreset: z.enum(['landscape', 'landscape-fhd', 'portrait', 'portrait-fhd', 'square', 'social']).default('portrait-fhd'),
      media: z.array(mediaSchema).optional().describe('Media to import into the project library.'),
      commands: commandsInput.optional().describe('Initial commands, e.g. ADD_CLIP for each media item.'),
    },
    // creates a new project
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    const commands = commandsOf(a.commands);
    const file = newProject(a.name, a.canvasPreset);
    const editor = openHeadlessProject(file, { resolveUrl: resolveAssetUrl(client) });
    const imported = await addMedia(editor, a.media);
    const audioAnalysis = needsBeatAnalysis(commands) ? await ensureBeatAnalysis(client, editor) : undefined;
    const result = commands?.length ? editor.apply(commands as unknown as AiCommand[]) : { applied: 0, errors: [], warnings: [], created: undefined };
    const out = editor.toProjectFile();
    const check = projectSchemaV2.safeParse(out);
    if (!check.success) throw new VividApiError(`Project failed validation before save: ${check.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, 500);
    const { assetId } = await saveProject(client, out, a.name);
    return json({ projectAssetId: assetId, editUrl: editUrlFor(client, assetId), imported, audioAnalysis, applied: result.applied, errors: result.errors, ...(result.warnings.length ? { warnings: result.warnings } : {}), created: result.created, timeline: summarize(editor.store.getState(), { subtitles: subtitlesOf(editor) }) });
  }));

  server.registerTool('vivid_edit_timeline', {
    title: 'Edit a video editor project (timeline commands)',
    description: `Apply editing commands to a saved editor project — clips, trims, speed and speed ramps, transitions, canvas preset (16:9 ↔ 9:16), texts (incl. animated gradient fills), word-level subtitles, masks, keyframes, audio — through the same engine as the VIVID web editor, then save it back under the same id. Optionally import media first. Returns applied/errors (plus warnings for things applied but likely not visible, e.g. motion blur on a still clip), the ids created, and the updated timeline. Render the result with vivid_render_project.\n${COMMANDS_DOC}`,
    inputSchema: {
      projectAssetId: z.string().min(1),
      commands: commandsInput.min(1),
      media: z.array(mediaSchema).optional().describe('Media to import into the library before applying the commands.'),
      dryRun: z.boolean().default(false).describe('Apply and report, but do not save.'),
    },
    // edits the project in place — commands can remove clips
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, g(async (a) => {
    const commands = commandsOf(a.commands)!;
    const { editor } = await loadProject(client, a.projectAssetId);
    const imported = await addMedia(editor, a.media);
    const audioAnalysis = needsBeatAnalysis(commands) ? await ensureBeatAnalysis(client, editor) : undefined;
    const result = editor.apply(commands as unknown as AiCommand[]);
    const out = editor.toProjectFile();
    const check = projectSchemaV2.safeParse(out);
    if (!check.success) throw new VividApiError(`Project failed validation after edit (not saved): ${check.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, 500);
    let saved = false;
    if (!a.dryRun && (result.applied > 0 || imported.length > 0)) {
      await saveProject(client, out, out.projectName || 'Editor Project', a.projectAssetId);
      saved = true;
    }
    return json({ projectAssetId: a.projectAssetId, editUrl: editUrlFor(client, a.projectAssetId), saved, imported, audioAnalysis, applied: result.applied, errors: result.errors, ...(result.warnings.length ? { warnings: result.warnings } : {}), created: result.created, timeline: summarize(editor.store.getState(), { missingAssets: editor.missingAssets, subtitles: subtitlesOf(editor) }) });
  }));

  server.registerTool('vivid_render_project', {
    title: 'Render editor project',
    description: 'Queue a render (MP4 export) of a saved video-editor project. VIVID renders in the browser: the job returns an `openUrl` — open it' + L(' (or pass openBrowser=true to open it automatically on this machine)', '') + ' and the editor renders, uploads the MP4 to the gallery and marks the job done. Poll with vivid_render_status. Requires being logged in on vividai.tv in that browser, preferably on a computer: phone browsers may stop a long render when the tab goes to the background.',
    inputSchema: {
      projectAssetId: z.string().describe('Editor project id from vivid_list_editor_projects.'),
      name: z.string().optional().describe('File name for the rendered video (without extension).'),
      ...localOnly({ openBrowser: z.boolean().default(false).describe('Open the render URL in the default browser of this machine.') }),
      wait: z.boolean().default(false).describe('Wait for completion (polls up to timeoutSec).'),
      timeoutSec: z.number().int().min(30).max(1800).default(600),
    },
    // queues a render, adds a new asset
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, g(async (a) => {
    const { data: job } = await client.post<RenderJob>('/api/render-jobs', { projectAssetId: a.projectAssetId, name: a.name });
    const opened = a.openBrowser && io ? io.openInBrowser(job.openUrl) : false;
    if (!a.wait) {
      return json({ renderJobId: job.id, status: job.status, openUrl: job.openUrl, opened, hint: opened
        ? 'The editor is rendering in your browser — poll vivid_render_status.'
        : 'Open openUrl in a browser logged into vividai.tv to run the render, then poll vivid_render_status.' });
    }
    const deadline = Date.now() + a.timeoutSec * 1000;
    let last = job;
    while (Date.now() < deadline) {
      await sleep(5000);
      last = (await client.get<RenderJob>(`/api/render-jobs/${job.id}`)).data;
      if (last.status === 'completed' || last.status === 'failed' || last.status === 'cancelled') break;
    }
    return json({ renderJobId: last.id, status: last.status, progress: last.progress, outputAssetId: last.outputAssetId,
      downloadUrl: await dl(last.downloadUrl ?? last.outputAssetId ?? undefined), error: last.error, openUrl: last.openUrl, opened });
  }));

  server.registerTool('vivid_render_status', {
    title: 'Render job status',
    description: 'Status of a render job created with vivid_render_project: queued, rendering (with progress), completed (with the output asset and download URL) or failed.',
    inputSchema: { renderJobId: z.string() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, g(async ({ renderJobId }) => {
    const { data: j } = await client.get<RenderJob>(`/api/render-jobs/${renderJobId}`);
    return json({ renderJobId: j.id, status: j.status, progress: j.progress, ...(openai ? {} : { executor: j.executor }), projectAssetId: j.projectAssetId,
      outputAssetId: j.outputAssetId, downloadUrl: await dl(j.downloadUrl ?? j.outputAssetId ?? undefined), error: j.error, openUrl: j.openUrl, createdAt: when(j.createdAt) });
  }));
}
