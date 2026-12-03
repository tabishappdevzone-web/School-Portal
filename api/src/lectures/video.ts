/**
 * Video adapter (SRS 5.22, 7.6, OD-16): the portal creates rooms and join links
 * through this interface so the provider can change without touching business logic.
 *   dev            built-in practice room inside the portal (no real video) — demo and tests
 *   bigbluebutton  BigBlueButton API (self-hosted or managed host) — recommended pilot
 *   jaas           Jitsi as a Service (8x8) with signed JWT room links — managed finalist
 */
import crypto from 'node:crypto';
import { config } from '../config';
import type { ProviderConfig } from '../messaging/providers';

export interface RoomInput { lectureId: string; tenantId: string; title: string; record: boolean; durationMin: number; welcome?: string }
export interface JoinInput { lectureId: string; tenantId: string; roomId: string; userId: string; fullName: string; role: 'host' | 'student' | 'observer'; audioOnly: boolean; record: boolean }

const hmacHex = (key: string, s: string) => crypto.createHmac('sha256', key).update(s).digest('hex');
/** Key that lets the built-in room page report presence for one user in one lecture. */
export const roomKey = (lectureId: string, userId: string) => hmacHex(config.jwtSecret, `lecture-room:${lectureId}:${userId}`);

function bbbUrl(cfg: ProviderConfig, call: string, params: Record<string, string>) {
  const qs = new URLSearchParams(params).toString();
  const alg = cfg.publicConfig.checksumAlgorithm === 'sha1' ? 'sha1' : 'sha256';
  const checksum = crypto.createHash(alg).update(call + qs + cfg.secret.sharedSecret).digest('hex');
  return `${String(cfg.publicConfig.url).replace(/\/$/, '')}/api/${call}?${qs}&checksum=${checksum}`;
}

/** Creates (or re-creates, idempotently) the provider room; returns the room id to store. */
export async function createRoom(cfg: ProviderConfig, r: RoomInput): Promise<{ roomId: string; meta?: Record<string, unknown> }> {
  if (cfg.provider === 'bigbluebutton') {
    const secret = crypto.randomBytes(9).toString('base64url');
    const url = bbbUrl(cfg, 'create', {
      name: r.title, meetingID: r.lectureId, attendeePW: `a${secret}`, moderatorPW: `m${secret}`, record: String(r.record), autoStartRecording: 'false',
      allowStartStopRecording: String(r.record), duration: String(r.durationMin + 30), webcamsOnlyForModerator: 'true', muteOnStart: 'true',
      'meta_analytics-callback-url': `${config.publicWebUrl}/api/v1/webhooks/video/bigbluebutton?t=${r.tenantId}`,
      meta_endCallbackUrl: `${config.publicWebUrl}/api/v1/webhooks/video/bigbluebutton/end?t=${r.tenantId}&l=${r.lectureId}&s=${hmacHex(config.jwtSecret, `bbb-end:${r.lectureId}`)}`,
      welcome: r.welcome ?? 'Welcome to the online lecture.',
    });
    const xml = await (await fetch(url)).text();
    if (!/<returncode>SUCCESS<\/returncode>/.test(xml)) throw Object.assign(new Error(xml.match(/<message>(.*?)<\/message>/)?.[1] ?? 'BigBlueButton create failed'), { code: 'VIDEO_PROVIDER' });
    return { roomId: r.lectureId, meta: { attendeePW: `a${secret}`, moderatorPW: `m${secret}` } };
  }
  if (cfg.provider === 'jaas') return { roomId: `lecture-${r.lectureId}` };
  return { roomId: `dev-${r.lectureId}` };
}

/** URL the participant is redirected to after the single-use portal link is consumed. */
export function joinUrl(cfg: ProviderConfig, j: JoinInput, meta: Record<string, any>): string {
  if (cfg.provider === 'bigbluebutton') {
    return bbbUrl(cfg, 'join', {
      fullName: j.role === 'observer' ? `Observer: ${j.fullName}` : j.fullName, meetingID: j.roomId,
      password: j.role === 'host' ? meta.moderatorPW : meta.attendeePW, role: j.role === 'host' ? 'MODERATOR' : 'VIEWER', userID: j.userId, redirect: 'true',
      // FR-OLL-08 low bandwidth: student video off by default, optional listen-only / audio-only
      'userdata-bbb_auto_share_webcam': 'false', 'userdata-bbb_skip_video_preview': 'true',
      'userdata-bbb_listen_only_mode': String(j.audioOnly), 'userdata-bbb_auto_join_audio': 'true',
      ...(j.audioOnly ? { 'userdata-bbb_force_listen_only': 'true' } : {}),
    });
  }
  if (cfg.provider === 'jaas') {
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b64({ alg: 'RS256', kid: cfg.publicConfig.kid, typ: 'JWT' });
    const body = b64({ aud: 'jitsi', iss: 'chat', sub: cfg.publicConfig.appId, room: j.roomId, nbf: now - 10, exp: now + 3 * 3600,
      context: { user: { id: j.userId, name: j.role === 'observer' ? `Observer: ${j.fullName}` : j.fullName, moderator: String(j.role === 'host') },
        features: { recording: String(j.role === 'host' && j.record), livestreaming: 'false', 'outbound-call': 'false', transcription: 'false' } } });
    const sig = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).sign(String(cfg.secret.privateKey).replace(/\\n/g, '\n')).toString('base64url');
    const conf = j.audioOnly ? '#config.startAudioOnly=true&config.startWithVideoMuted=true' : '#config.startWithVideoMuted=' + String(j.role !== 'host');
    return `https://8x8.vc/${cfg.publicConfig.appId}/${j.roomId}?jwt=${head}.${body}.${sig}${conf}`;
  }
  const qs = new URLSearchParams({ t: j.tenantId, u: j.userId, k: roomKey(j.lectureId, j.userId), ...(j.audioOnly ? { audio: '1' } : {}) });
  return `${config.publicWebUrl}/live/${j.lectureId}?${qs}`;
}

/** Ends the provider room (BigBlueButton); others end when the host leaves. */
export async function endRoom(cfg: ProviderConfig, roomId: string, meta: Record<string, any>) {
  if (cfg.provider === 'bigbluebutton' && meta.moderatorPW) await fetch(bbbUrl(cfg, 'end', { meetingID: roomId, password: meta.moderatorPW })).catch(() => {});
}

/** Recordings available at the provider (FR-OLL-05). */
export async function listRecordings(cfg: ProviderConfig, roomId: string): Promise<{ id: string; url: string; durationSec: number | null }[]> {
  if (cfg.provider !== 'bigbluebutton') return [];
  const xml = await (await fetch(bbbUrl(cfg, 'getRecordings', { meetingID: roomId }))).text();
  return [...xml.matchAll(/<recording>([\s\S]*?)<\/recording>/g)].map(m => {
    const rec = m[1];
    const start = Number(rec.match(/<startTime>(\d+)<\/startTime>/)?.[1]), end = Number(rec.match(/<endTime>(\d+)<\/endTime>/)?.[1]);
    return { id: rec.match(/<recordID>(.*?)<\/recordID>/)?.[1] ?? '', url: rec.match(/<url>(.*?)<\/url>/)?.[1] ?? '', durationSec: start && end ? Math.round((end - start) / 1000) : null };
  }).filter(r => r.id);
}

/** Verifies BigBlueButton's learning-analytics callback (JWT HS512 signed with the shared secret). */
export function verifyBbbAnalytics(cfg: ProviderConfig, authHeader: string | undefined): boolean {
  const token = String(authHeader ?? '').replace(/^Bearer\s+/i, '');
  const [h, b, s] = token.split('.');
  if (!h || !b || !s) return false;
  const expect = crypto.createHmac('sha512', cfg.secret.sharedSecret ?? '').update(`${h}.${b}`).digest('base64url');
  return expect.length === s.length && crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(s));
}
export const bbbEndSig = (lectureId: string) => hmacHex(config.jwtSecret, `bbb-end:${lectureId}`);
