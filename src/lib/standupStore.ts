import * as Y from 'yjs';

export type TopicStatus = 'queued' | 'done' | 'parked';

export interface TopicRecord {
  id: string;
  authorName: string;
  authorClientId: string;
  text: string;
  createdAt: number;
  order: number;
  status: TopicStatus;
}

export interface NoticeRecord {
  text: string;
  at: number;
}

export interface SessionState {
  mode: 'queue' | 'live';
  activeTopicId: string | null;
  stickStartedAt: number | null;
  moveOnVotes: string[];
  lastNotice: NoticeRecord | null;
  videoEnabled: boolean;
}

export interface StandupSnapshot {
  queuedTopics: TopicRecord[];
  finishedTopics: TopicRecord[];
  activeTopic: TopicRecord | null;
  session: SessionState;
}

const REMOTE_OR_LOCAL_ORIGIN = 'local';

function getTopicsMap(doc: Y.Doc): Y.Map<TopicRecord> {
  return doc.getMap<TopicRecord>('topics');
}

function getSessionMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>('session');
}

function compareTopics(a: TopicRecord, b: TopicRecord): number {
  return a.order - b.order || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function readQueuedTopics(doc: Y.Doc): TopicRecord[] {
  const topicsMap = getTopicsMap(doc);
  const queued: TopicRecord[] = [];
  topicsMap.forEach((topic) => {
    if (topic && topic.status === 'queued') {
      queued.push(topic);
    }
  });
  queued.sort(compareTopics);
  return queued;
}

function pickNextQueuedTopic(
  queued: TopicRecord[],
  onlineClientIds: ReadonlySet<string>,
  excludeId?: string,
): TopicRecord | null {
  const candidates = excludeId ? queued.filter((t) => t.id !== excludeId) : queued;
  if (candidates.length === 0) {
    return null;
  }

  if (onlineClientIds.size > 0) {
    const onlineMatch = candidates.find((t) => onlineClientIds.has(t.authorClientId));
    if (onlineMatch) {
      return onlineMatch;
    }
  }
  return candidates[0];
}

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns the democratic threshold required to wrap up an active topic (`>= 50%` of peers, min 2).
 */
export function getMoveOnThreshold(onlineCount: number): number {
  return Math.max(2, Math.ceil(onlineCount / 2));
}

export function readStandupSnapshot(doc: Y.Doc): StandupSnapshot {
  const topicsMap = getTopicsMap(doc);
  const sessionMap = getSessionMap(doc);

  const queuedTopics: TopicRecord[] = [];
  const finishedTopics: TopicRecord[] = [];

  topicsMap.forEach((topic) => {
    if (!topic) return;
    if (topic.status === 'queued') {
      queuedTopics.push(topic);
    } else {
      finishedTopics.push(topic);
    }
  });

  queuedTopics.sort(compareTopics);
  finishedTopics.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));

  const rawMode = sessionMap.get('mode');
  const rawActiveId = sessionMap.get('activeTopicId');
  const rawStartedAt = sessionMap.get('stickStartedAt');
  const rawVotes = sessionMap.get('moveOnVotes');
  const rawNotice = sessionMap.get('lastNotice');
  const videoEnabled = sessionMap.get('videoEnabled') === true;

  const activeTopicId = typeof rawActiveId === 'string' ? rawActiveId : null;
  const activeTopic =
    activeTopicId !== null
      ? (queuedTopics.find((topic) => topic.id === activeTopicId) ?? null)
      : null;

  const mode: 'queue' | 'live' =
    rawMode === 'live' && activeTopic !== null ? 'live' : 'queue';

  const moveOnVotes = Array.isArray(rawVotes)
    ? Array.from(new Set(rawVotes.filter((v): v is string => typeof v === 'string')))
    : [];

  const lastNotice =
    rawNotice &&
    typeof rawNotice === 'object' &&
    typeof (rawNotice as NoticeRecord).text === 'string' &&
    typeof (rawNotice as NoticeRecord).at === 'number'
      ? (rawNotice as NoticeRecord)
      : null;

  return {
    queuedTopics,
    finishedTopics,
    activeTopic,
    session: {
      mode,
      activeTopicId: activeTopic ? activeTopic.id : null,
      stickStartedAt: typeof rawStartedAt === 'number' ? rawStartedAt : null,
      moveOnVotes,
      lastNotice,
      videoEnabled,
    },
  };
}

export function setVideoEnabled(doc: Y.Doc, enabled: boolean): void {
  doc.transact(() => {
    getSessionMap(doc).set('videoEnabled', enabled);
  }, REMOTE_OR_LOCAL_ORIGIN);
}

export function addTopic(
  doc: Y.Doc,
  input: { authorName: string; authorClientId: string; text: string },
): TopicRecord | null {
  const text = input.text.trim();
  const authorName = input.authorName.trim();
  if (!text || !authorName) {
    return null;
  }

  let created: TopicRecord | null = null;
  doc.transact(() => {
    const topicsMap = getTopicsMap(doc);
    const queued = readQueuedTopics(doc);
    const maxOrder = queued.reduce((max, t) => Math.max(max, t.order), 0);
    const now = Date.now();
    created = {
      id: createId(),
      authorName,
      authorClientId: input.authorClientId,
      text,
      createdAt: now,
      order: maxOrder === 0 ? now : maxOrder + 1000,
      status: 'queued',
    };
    topicsMap.set(created.id, created);
  }, REMOTE_OR_LOCAL_ORIGIN);

  return created;
}

export function removeTopic(
  doc: Y.Doc,
  topicId: string,
  onlineClientIds: ReadonlySet<string> = new Set(),
): void {
  doc.transact(() => {
    const topicsMap = getTopicsMap(doc);
    const sessionMap = getSessionMap(doc);
    if (!topicsMap.has(topicId)) {
      return;
    }

    const wasActive = sessionMap.get('activeTopicId') === topicId && sessionMap.get('mode') === 'live';
    topicsMap.delete(topicId);

    if (wasActive) {
      const remaining = readQueuedTopics(doc);
      const next = pickNextQueuedTopic(remaining, onlineClientIds);
      sessionMap.set('moveOnVotes', []);
      if (next) {
        sessionMap.set('activeTopicId', next.id);
        sessionMap.set('stickStartedAt', Date.now());
      } else {
        sessionMap.set('mode', 'queue');
        sessionMap.set('activeTopicId', null);
        sessionMap.set('stickStartedAt', null);
      }
    }
  }, REMOTE_OR_LOCAL_ORIGIN);
}

export function startLiveMode(
  doc: Y.Doc,
  onlineClientIds: ReadonlySet<string> = new Set(),
): void {
  doc.transact(() => {
    const queued = readQueuedTopics(doc);
    const next = pickNextQueuedTopic(queued, onlineClientIds);
    const sessionMap = getSessionMap(doc);

    if (!next) {
      sessionMap.set('mode', 'queue');
      sessionMap.set('activeTopicId', null);
      sessionMap.set('stickStartedAt', null);
      sessionMap.set('moveOnVotes', []);
      return;
    }

    sessionMap.set('mode', 'live');
    sessionMap.set('activeTopicId', next.id);
    sessionMap.set('stickStartedAt', Date.now());
    sessionMap.set('moveOnVotes', []);
  }, REMOTE_OR_LOCAL_ORIGIN);
}

export function endLiveMode(doc: Y.Doc): void {
  doc.transact(() => {
    const sessionMap = getSessionMap(doc);
    sessionMap.set('mode', 'queue');
    sessionMap.set('activeTopicId', null);
    sessionMap.set('stickStartedAt', null);
    sessionMap.set('moveOnVotes', []);
  }, REMOTE_OR_LOCAL_ORIGIN);
}

function advanceStickFromActive(
  doc: Y.Doc,
  finishedStatus: 'done' | 'parked',
  onlineClientIds: ReadonlySet<string>,
  noticeText?: string,
): void {
  const topicsMap = getTopicsMap(doc);
  const sessionMap = getSessionMap(doc);
  const activeId = sessionMap.get('activeTopicId');

  if (typeof activeId === 'string') {
    const active = topicsMap.get(activeId);
    if (active && active.status === 'queued') {
      topicsMap.set(activeId, { ...active, status: finishedStatus });
    }
  }

  const remaining = readQueuedTopics(doc);
  const next = pickNextQueuedTopic(remaining, onlineClientIds);
  const now = Date.now();
  sessionMap.set('moveOnVotes', []);

  if (next) {
    sessionMap.set('mode', 'live');
    sessionMap.set('activeTopicId', next.id);
    sessionMap.set('stickStartedAt', now);
    if (noticeText) {
      sessionMap.set('lastNotice', { text: noticeText, at: now });
    }
  } else {
    sessionMap.set('mode', 'queue');
    sessionMap.set('activeTopicId', null);
    sessionMap.set('stickStartedAt', null);
    sessionMap.set('lastNotice', {
      text: noticeText ?? 'Stand-up queue complete — all topics covered.',
      at: now,
    });
  }
}

export function passStickNext(
  doc: Y.Doc,
  onlineClientIds: ReadonlySet<string> = new Set(),
): void {
  doc.transact(() => {
    advanceStickFromActive(doc, 'done', onlineClientIds);
  }, REMOTE_OR_LOCAL_ORIGIN);
}

export function passStickTo(doc: Y.Doc, topicId: string): void {
  doc.transact(() => {
    const topicsMap = getTopicsMap(doc);
    const topic = topicsMap.get(topicId);
    if (!topic) {
      return;
    }

    if (topic.status !== 'queued') {
      topicsMap.set(topicId, { ...topic, status: 'queued' });
    }

    const sessionMap = getSessionMap(doc);
    sessionMap.set('mode', 'live');
    sessionMap.set('activeTopicId', topicId);
    sessionMap.set('stickStartedAt', Date.now());
    sessionMap.set('moveOnVotes', []);
  }, REMOTE_OR_LOCAL_ORIGIN);
}

export function skipTopicForLater(
  doc: Y.Doc,
  topicId: string,
  onlineClientIds: ReadonlySet<string> = new Set(),
): void {
  doc.transact(() => {
    const topicsMap = getTopicsMap(doc);
    const topic = topicsMap.get(topicId);
    if (!topic || topic.status !== 'queued') {
      return;
    }

    const queued = readQueuedTopics(doc);
    const maxOrder = queued.reduce((max, t) => Math.max(max, t.order), 0);
    topicsMap.set(topicId, { ...topic, order: maxOrder + 1000 });

    const sessionMap = getSessionMap(doc);
    if (sessionMap.get('activeTopicId') === topicId && sessionMap.get('mode') === 'live') {
      const updatedQueued = readQueuedTopics(doc);
      const next = pickNextQueuedTopic(updatedQueued, onlineClientIds, topicId);
      const now = Date.now();
      sessionMap.set('moveOnVotes', []);
      if (next) {
        sessionMap.set('activeTopicId', next.id);
        sessionMap.set('stickStartedAt', now);
        sessionMap.set('lastNotice', {
          text: `Moved "${topic.text}" to the end of the queue.`,
          at: now,
        });
      } else {
        sessionMap.set('lastNotice', {
          text: 'Only one topic left in the queue.',
          at: now,
        });
      }
    }
  }, REMOTE_OR_LOCAL_ORIGIN);
}

/**
 * Toggles an equal peer's vote to wrap up the active topic.
 * When votes reach `getMoveOnThreshold(onlineCount)`, the topic is parked for follow-up and the stick advances.
 */
export function toggleMoveOnVote(
  doc: Y.Doc,
  voterClientId: string,
  onlineClientIds: ReadonlySet<string>,
): { parked: boolean; votesCount: number; threshold: number } {
  let result = { parked: false, votesCount: 0, threshold: 2 };

  doc.transact(() => {
    const snapshot = readStandupSnapshot(doc);
    if (snapshot.session.mode !== 'live' || !snapshot.activeTopic) {
      return;
    }

    const sessionMap = getSessionMap(doc);
    const activeTopic = snapshot.activeTopic;
    const pruned = snapshot.session.moveOnVotes.filter(
      (id) => id === voterClientId || onlineClientIds.size === 0 || onlineClientIds.has(id),
    );

    const hasVoted = pruned.includes(voterClientId);
    const nextVotes = hasVoted
      ? pruned.filter((id) => id !== voterClientId)
      : [...pruned, voterClientId];

    const effectiveOnlineCount = Math.max(onlineClientIds.size, nextVotes.length, 1);
    const threshold = getMoveOnThreshold(effectiveOnlineCount);

    if (nextVotes.length >= threshold) {
      advanceStickFromActive(
        doc,
        'parked',
        onlineClientIds,
        `Team voted to wrap up "${activeTopic.text}" — parked for follow-up.`,
      );
      result = { parked: true, votesCount: 0, threshold };
      return;
    }

    sessionMap.set('moveOnVotes', nextVotes);
    result = { parked: false, votesCount: nextVotes.length, threshold };
  }, REMOTE_OR_LOCAL_ORIGIN);

  return result;
}

export function reopenTopic(doc: Y.Doc, topicId: string): void {
  doc.transact(() => {
    const topicsMap = getTopicsMap(doc);
    const topic = topicsMap.get(topicId);
    if (!topic) {
      return;
    }
    const queued = readQueuedTopics(doc);
    const maxOrder = queued.reduce((max, t) => Math.max(max, t.order), 0);
    topicsMap.set(topicId, {
      ...topic,
      status: 'queued',
      order: maxOrder === 0 ? Date.now() : maxOrder + 1000,
    });
  }, REMOTE_OR_LOCAL_ORIGIN);
}

export function clearFinishedTopics(doc: Y.Doc): void {
  doc.transact(() => {
    const topicsMap = getTopicsMap(doc);
    const toDelete: string[] = [];
    topicsMap.forEach((topic, id) => {
      if (topic && topic.status !== 'queued') {
        toDelete.push(id);
      }
    });
    for (const id of toDelete) {
      topicsMap.delete(id);
    }
  }, REMOTE_OR_LOCAL_ORIGIN);
}

export function formatTeamsRecap(
  finishedTopics: TopicRecord[],
  queuedTopics: TopicRecord[],
): string {
  const covered = finishedTopics.filter((t) => t.status === 'done');
  const parked = finishedTopics.filter((t) => t.status === 'parked');

  const lines: string[] = ['### Morning Stand-up Recap'];

  if (covered.length > 0) {
    lines.push('', '**Covered**');
    for (const t of covered) {
      lines.push(`- **${t.authorName}**: ${t.text}`);
    }
  }

  if (parked.length > 0) {
    lines.push('', '**Parked for follow-up**');
    for (const t of parked) {
      lines.push(`- **${t.authorName}**: ${t.text}`);
    }
  }

  if (queuedTopics.length > 0) {
    lines.push('', '**Still in queue**');
    for (const t of queuedTopics) {
      lines.push(`- **${t.authorName}**: ${t.text}`);
    }
  }

  return lines.join('\n');
}
