import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { PopoutHud } from './components/PopoutHud';
import {
  generateRoomCode,
  getOrInitRoomCodeFromHash,
  normalizeRoomCode,
  rememberRoomCode,
} from './lib/roomCode';

const LazyMediaStage = lazy(() =>
  import('./components/MediaStage').then((mod) => ({ default: mod.MediaStage })),
);
import { formatTeamsRecap, getMoveOnThreshold } from './lib/standupStore';
import { useStandupRoom } from './lib/useStandupRoom';

const USER_NAME_STORAGE_KEY = 'standup:userName';
const NOSTR_ENABLED_STORAGE_KEY = 'standup:nostrEnabled';
const RUNNING_LONG_SECONDS = 300;

function isPopoutWindowMode(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('popout') === '1';
  } catch {
    return false;
  }
}

interface DocumentPictureInPictureApi {
  requestWindow: (options?: { width?: number; height?: number }) => Promise<Window>;
}

function getDocumentPiP(): DocumentPictureInPictureApi | null {
  const api = (window as unknown as { documentPictureInPicture?: DocumentPictureInPictureApi })
    .documentPictureInPicture;
  return api && typeof api.requestWindow === 'function' ? api : null;
}

function copyStylesToWindow(targetWin: Window): void {
  const targetHead = targetWin.document.head;
  for (const node of Array.from(document.querySelectorAll('link[rel="stylesheet"], style'))) {
    targetHead.appendChild(targetWin.document.importNode(node, true));
  }
  targetWin.document.title = 'Standup Stick — Mini HUD';
  targetWin.document.body.className = 'popout-body';
}

function readInitialNostrEnabled(): boolean {
  try {
    const params = new URLSearchParams(window.location.search);
    if (
      params.get('local') === '1' ||
      params.get('nostr') === '0' ||
      params.get('nostr') === 'false'
    ) {
      return false;
    }
    if (params.get('nostr') === '1' || params.get('nostr') === 'true') {
      return true;
    }
    const stored = window.localStorage.getItem(NOSTR_ENABLED_STORAGE_KEY);
    if (stored === 'false') return false;
  } catch {
    // Ignore storage/URL parsing failures.
  }
  return true;
}
const BUBBLE_THEMES = ['theme-mint', 'theme-lavender', 'theme-peach', 'theme-sky'] as const;
const PEER_TONES = ['', 'tone-peach', 'tone-sky', 'tone-butter'] as const;

function getBubbleTheme(topicId: string): (typeof BUBBLE_THEMES)[number] {
  let hash = 0;
  for (let i = 0; i < topicId.length; i += 1) {
    hash = (hash * 31 + topicId.charCodeAt(i)) >>> 0;
  }
  return BUBBLE_THEMES[hash % BUBBLE_THEMES.length];
}

function formatElapsed(startedAt: number | null, nowMs: number): { label: string; seconds: number } {
  if (!startedAt) {
    return { label: '00:00', seconds: 0 };
  }
  const seconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return {
    label: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
    seconds,
  };
}

function useElapsedSeconds(startedAt: number | null): { label: string; seconds: number } {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!startedAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  return formatElapsed(startedAt, nowMs);
}

const StickTimer = memo(function StickTimer({ startedAt }: { startedAt: number | null }) {
  const elapsed = useElapsedSeconds(startedAt);
  const isLong = elapsed.seconds >= RUNNING_LONG_SECONDS;

  return (
    <span className={isLong ? 'timer-badge long' : 'timer-badge'}>
      <span className={isLong ? 'dot warning' : 'dot online'} aria-hidden="true" />
      <span>
        {elapsed.label}
        {isLong ? ' · running long' : ''}
      </span>
    </span>
  );
});

const StickPacingPanel = memo(function StickPacingPanel({
  startedAt,
  voteCount,
  voteThreshold,
}: {
  startedAt: number | null;
  voteCount: number;
  voteThreshold: number;
}) {
  const elapsed = useElapsedSeconds(startedAt);
  const isLong = elapsed.seconds >= RUNNING_LONG_SECONDS;
  const isWarning = voteCount > 0 || isLong;

  const fillPercent =
    voteCount > 0
      ? Math.min(100, Math.round((voteCount / voteThreshold) * 100))
      : Math.min(100, Math.round((elapsed.seconds / RUNNING_LONG_SECONDS) * 100));

  const remainingSeconds = Math.max(0, RUNNING_LONG_SECONDS - elapsed.seconds);
  const remMins = Math.floor(remainingSeconds / 60);
  const remSecs = remainingSeconds % 60;
  const remainingLabel = `${remMins}:${String(remSecs).padStart(2, '0')} left`;

  return (
    <div className="vote-panel">
      <div className={isWarning ? 'vote-meter warning' : 'vote-meter'} aria-hidden="true">
        <div className="vote-meter-fill" style={{ width: `${fillPercent}%` }} />
      </div>
      <div className="vote-hint-row">
        <p className="vote-hint">
          {voteCount > 0
            ? `${voteCount} of ${voteThreshold} votes to wrap up and park this for follow-up.`
            : isLong
              ? 'Past 5 minutes — anyone can vote to wrap up and keep things moving.'
              : "5-minute pace — pass the stick whenever you're done."}
        </p>
        {!isLong && voteCount === 0 && <span className="vote-pace-tag">{remainingLabel}</span>}
      </div>
    </div>
  );
});

const TopicComposer = memo(function TopicComposer({
  initialName,
  onNameCommit,
  onAddTopic,
}: {
  initialName: string;
  onNameCommit: (name: string) => void;
  onAddTopic: (authorName: string, text: string) => unknown;
}) {
  const [draftName, setDraftName] = useState(initialName);
  const [topicText, setTopicText] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [topicError, setTopicError] = useState<string | null>(null);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const topicInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(USER_NAME_STORAGE_KEY, draftName);
      } catch {
        // Ignore storage failures in private browsing.
      }
      onNameCommit(draftName);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [draftName, onNameCommit]);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleanName = draftName.trim();
    const cleanTopic = topicText.trim();

    if (!cleanName) {
      setNameError('Add your name so teammates know whose topic this is.');
      nameInputRef.current?.focus();
      return;
    }
    if (!cleanTopic) {
      setTopicError('Write a quick topic or question to add to the queue.');
      topicInputRef.current?.focus();
      return;
    }

    onNameCommit(cleanName);
    const created = onAddTopic(cleanName, cleanTopic);
    if (created) {
      setTopicText('');
      setNameError(null);
      setTopicError(null);
      topicInputRef.current?.focus();
    }
  };

  return (
    <section aria-label="Add topic">
      <form className="topic-form" onSubmit={handleSubmit} noValidate>
        <div className="form-grid">
          <div className="field field-name">
            <label htmlFor="standup-name">
              Your name <span aria-hidden="true">*</span>
            </label>
            <input
              ref={nameInputRef}
              id="standup-name"
              name="userName"
              type="text"
              placeholder="Your name"
              autoComplete="name"
              enterKeyHint="next"
              required
              aria-invalid={nameError ? 'true' : undefined}
              aria-describedby={nameError ? 'name-error' : undefined}
              value={draftName}
              onChange={(e) => {
                setDraftName(e.target.value);
                if (nameError) setNameError(null);
              }}
            />
            {nameError && (
              <span id="name-error" className="field-error" role="alert">
                {nameError}
              </span>
            )}
          </div>

          <div className="field field-topic">
            <label htmlFor="standup-topic">
              Topic to share <span aria-hidden="true">*</span>
            </label>
            <div className="input-wrap">
              <span
                className="material-symbols-outlined icon-md input-icon"
                aria-hidden="true"
              >
                chat_bubble_outline
              </span>
              <input
                ref={topicInputRef}
                id="standup-topic"
                name="topicText"
                type="text"
                className="with-icon"
                placeholder="What are you working on, or what's blocking you?"
                enterKeyHint="done"
                required
                aria-invalid={topicError ? 'true' : undefined}
                aria-describedby={topicError ? 'topic-error' : undefined}
                value={topicText}
                onChange={(e) => {
                  setTopicText(e.target.value);
                  if (topicError) setTopicError(null);
                }}
              />
            </div>
            {topicError && (
              <span id="topic-error" className="field-error" role="alert">
                {topicError}
              </span>
            )}
          </div>

          <div className="field-submit">
            <button type="submit" className="btn btn-primary micro-squish">
              Add topic
            </button>
          </div>
        </div>
      </form>
    </section>
  );
});

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for non-HTTPS contexts or restricted clipboard permissions.
  }

  const prevFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    prevFocus?.focus({ preventScroll: true });
  }
}

export function App() {
  const [roomCode, setRoomCode] = useState<string>(() => getOrInitRoomCodeFromHash());
  const [initialUserName] = useState<string>(() => {
    try {
      return window.localStorage.getItem(USER_NAME_STORAGE_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [userName, setUserName] = useState<string>(initialUserName);
  const [nostrEnabled, setNostrEnabled] = useState<boolean>(() => readInitialNostrEnabled());

  const [copyLinkStatus, setCopyLinkStatus] = useState('');
  const [copyRecapStatus, setCopyRecapStatus] = useState('');
  const [dismissedNoticeAt, setDismissedNoticeAt] = useState<number | null>(null);
  const [popInIds, setPopInIds] = useState<ReadonlySet<string>>(() => new Set());
  const [p2pTab, setP2pTab] = useState<'invite' | 'join'>('invite');
  const [pendingInviteId, setPendingInviteId] = useState<string | null>(null);
  const [generatedOfferCode, setGeneratedOfferCode] = useState('');
  const [answerInput, setAnswerInput] = useState('');
  const [offerInput, setOfferInput] = useState('');
  const [generatedAnswerCode, setGeneratedAnswerCode] = useState('');
  const [p2pBusy, setP2pBusy] = useState(false);
  const [p2pError, setP2pError] = useState<string | null>(null);
  const [p2pCopied, setP2pCopied] = useState<'offer' | 'answer' | null>(null);
  const [pipContainer, setPipContainer] = useState<HTMLElement | null>(null);
  const [isPopoutRoute] = useState<boolean>(() => isPopoutWindowMode());

  const copyTimerRef = useRef<number | null>(null);
  const recapTimerRef = useRef<number | null>(null);
  const lastAnnouncementRef = useRef('');
  const relayDetailsRef = useRef<HTMLDetailsElement>(null);
  const clearDialogRef = useRef<HTMLDialogElement>(null);
  const p2pDialogRef = useRef<HTMLDialogElement>(null);
  const pipWindowRef = useRef<Window | null>(null);
  const knownTopicIdsRef = useRef<Set<string> | null>(null);
  const popTimersRef = useRef<Map<string, number>>(new Map());

  const {
    clientId,
    snapshot,
    peers,
    onlineClientIds,
    relayStatus,
    isSpeakerOnline,
    actions,
    media,
    directP2p,
  } = useStandupRoom(roomCode, userName, nostrEnabled);

  const connectedDirectCount = directP2p.peers.filter((p) => p.state === 'connected').length;

  const handleToggleNostr = () => {
    setNostrEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(NOSTR_ENABLED_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage failures.
      }
      return next;
    });
    if (relayDetailsRef.current) {
      relayDetailsRef.current.open = false;
    }
  };

  const handleCreateDirectOffer = async () => {
    setP2pError(null);
    setP2pBusy(true);
    try {
      if (pendingInviteId) {
        directP2p.cancelInvite(pendingInviteId);
      }
      const { inviteId, offerCode } = await directP2p.createOffer();
      setPendingInviteId(inviteId);
      setGeneratedOfferCode(offerCode);
      setAnswerInput('');
    } catch (err) {
      setP2pError(err instanceof Error ? err.message : 'Unable to generate invite code.');
    } finally {
      setP2pBusy(false);
    }
  };

  const handleCompleteDirectAnswer = async () => {
    if (!pendingInviteId) {
      setP2pError('Generate an invite code first.');
      return;
    }
    setP2pError(null);
    setP2pBusy(true);
    try {
      await directP2p.acceptAnswer(pendingInviteId, answerInput);
      setPendingInviteId(null);
      setGeneratedOfferCode('');
      setAnswerInput('');
    } catch (err) {
      setP2pError(err instanceof Error ? err.message : 'Unable to apply answer code.');
    } finally {
      setP2pBusy(false);
    }
  };

  const handleJoinDirectOffer = async () => {
    setP2pError(null);
    setP2pBusy(true);
    try {
      const { answerCode } = await directP2p.acceptOffer(offerInput);
      setGeneratedAnswerCode(answerCode);
    } catch (err) {
      setP2pError(err instanceof Error ? err.message : 'Unable to create answer code.');
    } finally {
      setP2pBusy(false);
    }
  };

  const handleCopyP2pCode = async (kind: 'offer' | 'answer', code: string) => {
    const ok = await copyTextSafe(code);
    if (ok) {
      setP2pCopied(kind);
      window.setTimeout(() => setP2pCopied((prev) => (prev === kind ? null : prev)), 1800);
    }
  };

  const handleTogglePopout = async () => {
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      pipWindowRef.current.close();
      pipWindowRef.current = null;
      setPipContainer(null);
      return;
    }

    const estimatedHeight = Math.max(
      230,
      Math.min(
        540,
        (snapshot.session.mode === 'live' && activeTopic ? 205 : 145) +
          upNextTopics.length * 48 +
          (snapshot.finishedTopics.length > 0 ? 34 + snapshot.finishedTopics.length * 40 : 0),
      ),
    );

    const docPiP = getDocumentPiP();
    if (docPiP) {
      try {
        const pipWin = await docPiP.requestWindow({ width: 348, height: estimatedHeight });
        copyStylesToWindow(pipWin);
        const mount = pipWin.document.createElement('div');
        mount.className = 'popout-mount';
        pipWin.document.body.appendChild(mount);
        pipWindowRef.current = pipWin;
        setPipContainer(mount);
        pipWin.addEventListener(
          'pagehide',
          () => {
            pipWindowRef.current = null;
            setPipContainer(null);
          },
          { once: true },
        );
        return;
      } catch {
        // Fall through to standard compact popup window.
      }
    }

    const url = new URL(window.location.href);
    url.searchParams.set('popout', '1');
    url.hash = `#${roomCode}`;
    window.open(
      url.toString(),
      'standup-stick-popout',
      `popup=yes,width=356,height=${estimatedHeight + 24}`,
    );
  };

  const handleJumpToComposer = () => {
    const topicEl = document.getElementById('standup-topic') as HTMLInputElement | null;
    if (topicEl) {
      topicEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      window.setTimeout(() => topicEl.focus({ preventScroll: true }), 260);
    }
  };

  useEffect(() => {
    const handleHashChange = () => {
      const next = normalizeRoomCode(window.location.hash);
      if (next && next !== roomCode) {
        setRoomCode(next);
        setDismissedNoticeAt(null);
        knownTopicIdsRef.current = null;
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [roomCode]);

  useEffect(() => {
    document.title = `Standup #${roomCode}`;
    rememberRoomCode(roomCode);
  }, [roomCode]);

  useEffect(() => {
    const closeOnOutsideClick = (e: MouseEvent) => {
      const details = relayDetailsRef.current;
      if (details?.open && !details.contains(e.target as Node)) {
        details.open = false;
      }
    };
    const closeOnEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && relayDetailsRef.current?.open) {
        relayDetailsRef.current.open = false;
      }
    };
    document.addEventListener('click', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('click', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, []);

  useEffect(() => {
    const popTimers = popTimersRef.current;
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      if (recapTimerRef.current) window.clearTimeout(recapTimerRef.current);
      for (const timer of popTimers.values()) {
        window.clearTimeout(timer);
      }
      popTimers.clear();
      if (pipWindowRef.current && !pipWindowRef.current.closed) {
        pipWindowRef.current.close();
      }
    };
  }, []);

  const activeTopic = snapshot.activeTopic;
  const upNextTopics = useMemo(() => {
    if (!activeTopic) return snapshot.queuedTopics;
    return snapshot.queuedTopics.filter((topic) => topic.id !== activeTopic.id);
  }, [activeTopic, snapshot.queuedTopics]);

  // Trigger quick, snappy 1.5s pop-in entrance animation only for newly added bubbles.
  useEffect(() => {
    const currentIds = new Set(upNextTopics.map((t) => t.id));
    if (knownTopicIdsRef.current === null) {
      knownTopicIdsRef.current = currentIds;
      return;
    }

    const newlyAdded: string[] = [];
    for (const id of currentIds) {
      if (!knownTopicIdsRef.current.has(id)) {
        newlyAdded.push(id);
      }
    }
    knownTopicIdsRef.current = currentIds;

    if (newlyAdded.length === 0) return;

    setPopInIds((prev) => {
      const next = new Set(prev);
      for (const id of newlyAdded) next.add(id);
      return next;
    });

    for (const id of newlyAdded) {
      const existing = popTimersRef.current.get(id);
      if (existing) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        popTimersRef.current.delete(id);
        setPopInIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, 1500);
      popTimersRef.current.set(id, timer);
    }
  }, [upNextTopics]);

  // Show queued-topic authors who haven't joined yet as muted "(away)" chips.
  const awayAuthors = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const topic of snapshot.queuedTopics) {
      const clean = topic.authorName.trim();
      const key = clean.toLowerCase();
      if (!clean || seen.has(key)) continue;
      if (!isSpeakerOnline(topic.authorClientId, clean)) {
        seen.add(key);
        list.push(clean);
      }
    }
    return list;
  }, [snapshot.queuedTopics, isSpeakerOnline]);

  const handleNameCommit = useCallback((nextName: string) => {
    setUserName(nextName);
  }, []);

  const announceCopy = (
    setter: (value: string) => void,
    timerRef: { current: number | null },
    ok: boolean,
  ) => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    let message = ok ? 'Copied!' : 'Copy failed';
    if (message === lastAnnouncementRef.current) {
      message += '\u00A0';
    }
    lastAnnouncementRef.current = message;
    setter(message);
    timerRef.current = window.setTimeout(() => {
      setter('');
    }, 1800);
  };

  const handleCopyInviteLink = async () => {
    const ok = await copyTextSafe(window.location.href);
    announceCopy(setCopyLinkStatus, copyTimerRef, ok);
  };

  const handleCopyRecap = async () => {
    const recap = formatTeamsRecap(snapshot.finishedTopics, snapshot.queuedTopics);
    const ok = await copyTextSafe(recap);
    announceCopy(setCopyRecapStatus, recapTimerRef, ok);
  };

  const handleCreateNewRoom = () => {
    const nextCode = generateRoomCode();
    window.location.hash = `#${nextCode}`;
    setRoomCode(nextCode);
    setDismissedNoticeAt(null);
    knownTopicIdsRef.current = null;
  };

  const validMoveOnVotes = useMemo(
    () =>
      snapshot.session.moveOnVotes.filter(
        (id) => id === clientId || onlineClientIds.has(id),
      ),
    [snapshot.session.moveOnVotes, clientId, onlineClientIds],
  );

  const hasVotedToMoveOn = validMoveOnVotes.includes(clientId);
  const effectiveOnlineCount = Math.max(peers.length, validMoveOnVotes.length, 1);
  const voteThreshold = getMoveOnThreshold(effectiveOnlineCount);

  const activeNotice =
    snapshot.session.lastNotice && snapshot.session.lastNotice.at !== dismissedNoticeAt
      ? snapshot.session.lastNotice
      : null;

  const handleBubbleKeyDown = (e: KeyboardEvent<HTMLDivElement>, topicId: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      actions.passStickTo(topicId);
    }
  };

  const activeSpeakerHere = activeTopic
    ? isSpeakerOnline(activeTopic.authorClientId, activeTopic.authorName)
    : false;

  const isCurrentSpeaker = Boolean(
    snapshot.session.mode === 'live' &&
      activeTopic &&
      (activeTopic.authorClientId === clientId ||
        (userName.trim() !== '' &&
          activeTopic.authorName.trim().toLowerCase() === userName.trim().toLowerCase())),
  );

  // Only the active speaker can pass the talking stick while live; anyone can start from prep queue.
  const canPassStick = snapshot.session.mode !== 'live' || !activeTopic || isCurrentSpeaker;

  const isLinkCopied = copyLinkStatus.trim().startsWith('Copied');

  const popoutHudElement = (
    <PopoutHud
      mode={snapshot.session.mode}
      activeTopic={activeTopic}
      activeSpeakerHere={activeSpeakerHere}
      canPassStick={canPassStick}
      stickStartedAt={snapshot.session.stickStartedAt}
      upNextTopics={upNextTopics}
      finishedTopics={snapshot.finishedTopics}
      voteCount={validMoveOnVotes.length}
      voteThreshold={voteThreshold}
      hasVoted={hasVotedToMoveOn}
      onlineCount={peers.length}
      onStartStandup={actions.startLiveMode}
      onPassStick={actions.passStickNext}
      onToggleVote={actions.toggleMoveOnVote}
      onSkipTopic={actions.skipTopicForLater}
      onPassStickTo={actions.passStickTo}
      onClosePopout={
        pipContainer
          ? () => {
              pipWindowRef.current?.close();
            }
          : undefined
      }
    />
  );

  if (isPopoutRoute) {
    return <div className="popout-standalone">{popoutHudElement}</div>;
  }

  return (
    <div className="app-shell">
      <header className="site-header">
        <div className="top-bar">
          <div className="brand-group">
            <div className="brand-badge" aria-hidden="true">
              <span className="material-symbols-outlined icon-brand">graphic_eq</span>
            </div>
            <div className="brand-block">
              <h1 tabIndex={-1}>Standup Stick</h1>
              <p className="subtitle">
                Peer-to-peer daily stand-up — just share your private room link.
              </p>
            </div>
          </div>

          <div className="room-controls">
            <button
              type="button"
              className="chip-room micro-squish"
              title="Copy room link"
              onClick={() => void handleCopyInviteLink()}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                {isLinkCopied ? 'check' : 'lock'}
              </span>
              <span>#{roomCode}</span>
            </button>

            <span className="copy-wrap">
              <button
                type="button"
                className="btn btn-secondary micro-squish"
                onClick={() => void handleCopyInviteLink()}
              >
                <span
                  className="material-symbols-outlined icon-sm icon-accent"
                  aria-hidden="true"
                >
                  {isLinkCopied ? 'check' : 'content_copy'}
                </span>
                <span>{copyLinkStatus ? copyLinkStatus.trim() : 'Copy invite link'}</span>
              </button>
              <span className="status-bubble" role="status" data-visible={false}>
                {copyLinkStatus}
              </span>
            </span>

            <button
              type="button"
              className={
                pipContainer
                  ? 'btn btn-secondary popout-active-btn micro-squish'
                  : 'btn btn-secondary micro-squish'
              }
              title="Open always-on-top mini window for during the meeting"
              onClick={() => void handleTogglePopout()}
            >
              <span className="material-symbols-outlined icon-sm icon-accent" aria-hidden="true">
                picture_in_picture_alt
              </span>
              <span>{pipContainer ? 'Close pop-out' : 'Pop out'}</span>
            </button>

            <button
              type="button"
              className="btn btn-tertiary micro-squish"
              onClick={handleCreateNewRoom}
            >
              New room
            </button>
          </div>
        </div>

        <div className="presence-bar" aria-label="Connected peers and network status">
          <div className="peer-pills">
            <span className="peer-count">{peers.length} online:</span>
            {peers.map((peer, idx) => {
              const toneClass = peer.isSelf
                ? 'peer-chip self micro-squish'
                : `peer-chip ${PEER_TONES[idx % PEER_TONES.length]} micro-squish`;
              return (
                <span key={peer.clientId} className={toneClass}>
                  <span className="dot online" aria-hidden="true" />
                  <span>
                    {peer.name}
                    {peer.isSelf ? ' (you)' : ''}
                  </span>
                </span>
              );
            })}
            {awayAuthors.map((name) => (
              <span key={`away:${name}`} className="peer-chip away micro-squish">
                <span className="dot" aria-hidden="true" />
                <span>{name} (away)</span>
              </span>
            ))}
          </div>
        </div>
      </header>

      <main className="main-column">
        {snapshot.session.videoEnabled && (
          <Suspense fallback={null}>
            <LazyMediaStage
              localClientId={clientId}
              peers={peers}
              activeSpeakerClientId={activeTopic?.authorClientId ?? null}
              media={media}
            />
          </Suspense>
        )}

        <div className="notice-slot" aria-live="polite">
          {activeNotice && (
            <div className="notice-banner">
              <span>{activeNotice.text}</span>
              <button
                type="button"
                className="notice-dismiss micro-squish"
                aria-label="Dismiss notice"
                onClick={() => setDismissedNoticeAt(activeNotice.at)}
              >
                <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                  close
                </span>
              </button>
            </div>
          )}
        </div>

        <section aria-label="Active talking stick">
          {snapshot.session.mode === 'live' && activeTopic ? (
            <article key={activeTopic.id} className="stick-card stick-pass-pop">
              <header className="stick-header">
                <div className="stick-title-group">
                  <span className="stick-eyebrow">Talking stick</span>
                  <span className={activeSpeakerHere ? 'speaker-pill here' : 'speaker-pill away'}>
                    <span
                      className={activeSpeakerHere ? 'dot online' : 'dot'}
                      aria-hidden="true"
                    />
                    <span>
                      {activeTopic.authorName} ({activeSpeakerHere ? 'here' : 'away'})
                    </span>
                  </span>
                </div>

                <StickTimer startedAt={snapshot.session.stickStartedAt} />
              </header>

              <div className="stick-body">
                <h2 className="stick-topic-text">{activeTopic.text}</h2>

                <StickPacingPanel
                  startedAt={snapshot.session.stickStartedAt}
                  voteCount={validMoveOnVotes.length}
                  voteThreshold={voteThreshold}
                />
              </div>

              <footer className="stick-actions">
                {isCurrentSpeaker && (
                  <button
                    type="button"
                    className="btn btn-primary micro-squish"
                    onClick={actions.passStickNext}
                  >
                    <span>{upNextTopics.length > 0 ? 'Pass talking stick' : 'Finish topic'}</span>
                    <span className="material-symbols-outlined icon-md" aria-hidden="true">
                      {upNextTopics.length > 0 ? 'arrow_forward' : 'check_circle'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  className={
                    hasVotedToMoveOn
                      ? 'btn btn-warning active micro-squish'
                      : 'btn btn-warning micro-squish'
                  }
                  aria-pressed={hasVotedToMoveOn}
                  onClick={actions.toggleMoveOnVote}
                >
                  {hasVotedToMoveOn ? 'Voted to wrap up' : 'Vote to wrap up'} (
                  {validMoveOnVotes.length}/{voteThreshold})
                </button>

                {isCurrentSpeaker && (
                  <button
                    type="button"
                    className="btn btn-tertiary-lg hover-sky micro-squish"
                    onClick={() => actions.skipTopicForLater(activeTopic.id)}
                  >
                    Skip for later
                  </button>
                )}

                <button
                  type="button"
                  className="btn btn-tertiary-lg hover-lavender push-end micro-squish"
                  onClick={actions.endLiveMode}
                >
                  <span className="material-symbols-outlined icon-md" aria-hidden="true">
                    pause
                  </span>
                  <span>Pause stand-up</span>
                </button>
              </footer>
            </article>
          ) : (
            <div className="queue-mode-banner">
              <div className="queue-mode-copy">
                <span className="stick-eyebrow">Ready to start</span>
                <h2>
                  {snapshot.queuedTopics.length > 0
                    ? `${snapshot.queuedTopics.length} topic${snapshot.queuedTopics.length === 1 ? '' : 's'} in the queue`
                    : 'Add your stand-up topics'}
                </h2>
                <p>
                  {snapshot.queuedTopics.length > 0
                    ? 'Start the stand-up to pass the talking stick, or click any topic below to jump right in.'
                    : 'Enter your name and a topic below, then share the room link so your team can add theirs.'}
                </p>
              </div>
              {snapshot.queuedTopics.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary micro-squish"
                  onClick={actions.startLiveMode}
                >
                  <span className="material-symbols-outlined icon-md" aria-hidden="true">
                    play_arrow
                  </span>
                  <span>Start stand-up</span>
                </button>
              )}
            </div>
          )}
        </section>

        <section aria-label="Up next topics" className="bubbles-section">
          <div className="section-header">
            <div className="section-title-group">
              <h3>Up next</h3>
              <span key={upNextTopics.length} className="count-badge badge-boing">
                {upNextTopics.length}
              </span>
            </div>
            <p className="section-hint">
              {canPassStick
                ? 'Click any topic to pass the talking stick.'
                : `Only ${activeTopic?.authorName ?? 'the current speaker'} can pass the talking stick.`}
            </p>
          </div>

          {upNextTopics.length === 0 ? (
            <p className="empty-state">
              {activeTopic
                ? "That's the last topic — add another below if something comes up."
                : 'No topics yet — add your first one below.'}
            </p>
          ) : (
            <div className="bubbles-grid">
              {upNextTopics.map((topic, index) => {
                const online = isSpeakerOnline(topic.authorClientId, topic.authorName);
                const themeClass = getBubbleTheme(topic.id);
                const motionClass = popInIds.has(topic.id)
                  ? 'topic-pop-in'
                  : index % 2 === 0
                    ? 'bubble-bounce-a'
                    : 'bubble-bounce-b';

                return (
                  <div
                    key={topic.id}
                    role={canPassStick ? 'button' : undefined}
                    tabIndex={canPassStick ? 0 : undefined}
                    className={`topic-bubble ${themeClass} ${motionClass}${canPassStick ? ' micro-squish' : ' readonly'}`}
                    onClick={canPassStick ? () => actions.passStickTo(topic.id) : undefined}
                    onKeyDown={canPassStick ? (e) => handleBubbleKeyDown(e, topic.id) : undefined}
                  >
                    <div className="bubble-top">
                      <span className={online ? 'bubble-speaker' : 'bubble-speaker away'}>
                        <span
                          className={online ? 'dot online' : 'dot'}
                          aria-hidden="true"
                        />
                        <span>
                          {topic.authorName} · {online ? 'ready' : 'away'}
                        </span>
                      </span>
                      <span className="bubble-index">#{index + 1}</span>
                    </div>

                    <p className="bubble-text">{topic.text}</p>

                    <div className="bubble-footer">
                      {canPassStick ? (
                        <span className="bubble-give-label">
                          <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                            toll
                          </span>
                          <span>Give stick</span>
                        </span>
                      ) : (
                        <span className="bubble-queued-label">Queued</span>
                      )}

                      <button
                        type="button"
                        className="bubble-remove-btn micro-squish"
                        aria-label={`Remove topic: ${topic.text}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          actions.removeTopic(topic.id);
                        }}
                      >
                        <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                          close
                        </span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <TopicComposer
          initialName={initialUserName}
          onNameCommit={handleNameCommit}
          onAddTopic={actions.addTopic}
        />

        {snapshot.finishedTopics.length > 0 && (
          <section className="finished-section" aria-labelledby="finished-heading">
            <div className="section-header">
              <div className="section-title-group">
                <h3 id="finished-heading">Covered &amp; parked</h3>
                <span className="count-badge">{snapshot.finishedTopics.length}</span>
              </div>
              <div className="section-actions">
                <span className="copy-wrap">
                  <button
                    type="button"
                    className="btn btn-small micro-squish"
                    onClick={() => void handleCopyRecap()}
                  >
                    <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                      {copyRecapStatus ? 'check' : 'content_copy'}
                    </span>
                    <span>Copy recap</span>
                  </button>
                  <span
                    className="status-bubble"
                    role="status"
                    data-visible={copyRecapStatus !== ''}
                  >
                    {copyRecapStatus}
                  </span>
                </span>
                <button
                  type="button"
                  className="btn btn-small btn-ghost micro-squish"
                  onClick={() => clearDialogRef.current?.showModal()}
                >
                  Clear list
                </button>
              </div>
            </div>

            <ul className="finished-list" role="list">
              {snapshot.finishedTopics.map((topic) => (
                <li key={topic.id} className="finished-row">
                  <div className="finished-main">
                    <div className="finished-meta">
                      <span className="speaker-name">{topic.authorName}</span>
                      <span
                        className={
                          topic.status === 'parked' ? 'outcome-pill parked' : 'outcome-pill done'
                        }
                      >
                        {topic.status === 'parked' ? 'Parked for follow-up' : 'Covered'}
                      </span>
                    </div>
                    <p className="finished-text">{topic.text}</p>
                  </div>

                  <button
                    type="button"
                    className="btn btn-small micro-squish"
                    onClick={() => actions.reopenTopic(topic.id)}
                  >
                    Put back
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>

      <footer className="site-footer">
        <div className="footer-top">
          <div className="footer-left-controls">
            <div
              className="switch-pill"
              onClick={() => actions.setVideoEnabled(!snapshot.session.videoEnabled)}
            >
              <span className="switch-label">Video &amp; screen sharing</span>
              <button
                type="button"
                role="switch"
                aria-checked={snapshot.session.videoEnabled}
                aria-label="Video and screen sharing"
                className="switch-btn micro-squish"
                onClick={(e) => {
                  e.stopPropagation();
                  actions.setVideoEnabled(!snapshot.session.videoEnabled);
                }}
              >
                <span className="switch-thumb" />
              </button>
              <span
                className={snapshot.session.videoEnabled ? 'switch-state live' : 'switch-state'}
              >
                {snapshot.session.videoEnabled ? 'On' : 'Off'}
              </span>
            </div>

            <div className="sync-controls">
              <div
                className={nostrEnabled ? 'sync-toggle-pill' : 'sync-toggle-pill local-only'}
                onClick={handleToggleNostr}
              >
                <span className="sync-toggle-label">Nostr</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={nostrEnabled}
                  aria-label="Nostr relay sync"
                  className="switch-btn switch-btn-sm micro-squish"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleNostr();
                  }}
                >
                  <span className="switch-thumb" />
                </button>
                <span className={nostrEnabled ? 'sync-toggle-state on' : 'sync-toggle-state'}>
                  {nostrEnabled ? 'On' : 'Off'}
                </span>
              </div>

              {nostrEnabled ? (
                <details ref={relayDetailsRef} className="relay-details">
                  <summary>
                    <span
                      className={relayStatus.connected > 0 ? 'dot sm online' : 'dot sm'}
                      aria-hidden="true"
                    />
                    <span>
                      Relays: {relayStatus.connected}/{relayStatus.total}
                    </span>
                  </summary>
                  <div className="relay-popover">
                    <ul className="relay-list" role="list">
                      {relayStatus.relays.map((relay) => (
                        <li key={relay.url}>
                          <span
                            className={relay.connected ? 'dot sm online' : 'dot sm'}
                            aria-hidden="true"
                          />
                          <code>{relay.url.replace('wss://', '')}</code>
                          <span className="relay-state">
                            {relay.connected ? 'connected' : 'connecting'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </details>
              ) : (
                <button
                  type="button"
                  className="local-mode-badge p2p-trigger-btn micro-squish"
                  onClick={() => {
                    setP2pError(null);
                    p2pDialogRef.current?.showModal();
                  }}
                >
                  <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                    hub
                  </span>
                  <span>
                    {connectedDirectCount > 0
                      ? `Direct P2P (${connectedDirectCount})`
                      : 'Connect peer'}
                  </span>
                </button>
              )}
            </div>
          </div>

          <a
            href="./architecture.html"
            target="_blank"
            rel="noopener noreferrer"
            className="footer-encryption"
          >
            <span className="material-symbols-outlined icon-sm" aria-hidden="true">
              {nostrEnabled ? 'verified_user' : 'laptop_mac'}
            </span>
            <span>
              {nostrEnabled
                ? 'End-to-end encrypted over Nostr port-443 relays'
                : 'Running locally without Nostr relays · Architecture'}
            </span>
            <span className="material-symbols-outlined icon-sm" aria-hidden="true">
              open_in_new
            </span>
          </a>
        </div>
      </footer>

      <dialog
        ref={clearDialogRef}
        className="confirm-dialog"
        aria-labelledby="clear-dialog-title"
        aria-describedby="clear-dialog-desc"
        onClick={(e) => {
          if (e.target === clearDialogRef.current) {
            clearDialogRef.current.close();
          }
        }}
      >
        <div className="confirm-dialog-body">
          <div className="confirm-dialog-header">
            <span className="confirm-dialog-icon" aria-hidden="true">
              <span className="material-symbols-outlined icon-md">delete_sweep</span>
            </span>
            <h3 id="clear-dialog-title">Clear covered &amp; parked list?</h3>
          </div>
          <p id="clear-dialog-desc" className="confirm-dialog-desc">
            This will remove {snapshot.finishedTopics.length} finished{' '}
            {snapshot.finishedTopics.length === 1 ? 'topic' : 'topics'} for everyone in this room.
            Copy a recap first if you want to keep a record.
          </p>
          <div className="confirm-dialog-actions">
            <button
              type="button"
              className="btn btn-tertiary-lg hover-lavender micro-squish"
              onClick={() => clearDialogRef.current?.close()}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary micro-squish"
              onClick={() => {
                actions.clearFinishedTopics();
                clearDialogRef.current?.close();
              }}
            >
              Yes, clear list
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={p2pDialogRef}
        className="confirm-dialog p2p-dialog"
        aria-labelledby="p2p-dialog-title"
        aria-describedby="p2p-dialog-desc"
        onClick={(e) => {
          if (e.target === p2pDialogRef.current) {
            p2pDialogRef.current.close();
          }
        }}
      >
        <div className="confirm-dialog-body">
          <div className="p2p-dialog-top">
            <div className="confirm-dialog-header">
              <span className="confirm-dialog-icon p2p-icon" aria-hidden="true">
                <span className="material-symbols-outlined icon-md">hub</span>
              </span>
              <div>
                <h3 id="p2p-dialog-title">Direct P2P connect</h3>
                <p id="p2p-dialog-desc" className="confirm-dialog-desc">
                  Sync directly over your local network — no Nostr, no server.
                </p>
              </div>
            </div>
            <button
              type="button"
              className="bubble-remove-btn micro-squish"
              aria-label="Close direct P2P dialog"
              onClick={() => p2pDialogRef.current?.close()}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                close
              </span>
            </button>
          </div>

          <div className="p2p-tabs" role="tablist" aria-label="Connection role">
            <button
              type="button"
              role="tab"
              aria-selected={p2pTab === 'invite'}
              className={p2pTab === 'invite' ? 'p2p-tab active' : 'p2p-tab'}
              onClick={() => {
                setP2pTab('invite');
                setP2pError(null);
              }}
            >
              1. Invite a colleague
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={p2pTab === 'join'}
              className={p2pTab === 'join' ? 'p2p-tab active' : 'p2p-tab'}
              onClick={() => {
                setP2pTab('join');
                setP2pError(null);
              }}
            >
              2. Join a colleague
            </button>
          </div>

          {p2pError && (
            <p className="p2p-error" role="alert">
              {p2pError}
            </p>
          )}

          {p2pTab === 'invite' ? (
            <div className="p2p-panel">
              <div className="p2p-step">
                <div className="p2p-step-head">
                  <span className="p2p-step-label">Step 1: Send your invite code</span>
                  <button
                    type="button"
                    className="btn btn-small micro-squish"
                    disabled={p2pBusy}
                    onClick={() => void handleCreateDirectOffer()}
                  >
                    {p2pBusy ? 'Generating…' : generatedOfferCode ? 'New invite' : 'Generate invite'}
                  </button>
                </div>

                {generatedOfferCode && (
                  <div className="p2p-code-box">
                    <textarea
                      readOnly
                      rows={3}
                      className="p2p-textarea"
                      value={generatedOfferCode}
                      aria-label="Generated invite code"
                    />
                    <button
                      type="button"
                      className="btn btn-secondary micro-squish"
                      onClick={() => void handleCopyP2pCode('offer', generatedOfferCode)}
                    >
                      <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                        {p2pCopied === 'offer' ? 'check' : 'content_copy'}
                      </span>
                      <span>{p2pCopied === 'offer' ? 'Copied!' : 'Copy invite code'}</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="p2p-step">
                <label htmlFor="p2p-answer-input" className="p2p-step-label">
                  Step 2: Paste their answer code
                </label>
                <textarea
                  id="p2p-answer-input"
                  rows={3}
                  className="p2p-textarea"
                  placeholder="Paste standup-p2p:... answer from your colleague"
                  value={answerInput}
                  onChange={(e) => setAnswerInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary micro-squish"
                  disabled={p2pBusy || !pendingInviteId || !answerInput.trim()}
                  onClick={() => void handleCompleteDirectAnswer()}
                >
                  Connect peer
                </button>
              </div>
            </div>
          ) : (
            <div className="p2p-panel">
              <div className="p2p-step">
                <label htmlFor="p2p-offer-input" className="p2p-step-label">
                  Step 1: Paste your colleague&apos;s invite code
                </label>
                <textarea
                  id="p2p-offer-input"
                  rows={3}
                  className="p2p-textarea"
                  placeholder="Paste standup-p2p:... invite from your colleague"
                  value={offerInput}
                  onChange={(e) => setOfferInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary micro-squish"
                  disabled={p2pBusy || !offerInput.trim()}
                  onClick={() => void handleJoinDirectOffer()}
                >
                  {p2pBusy ? 'Creating answer…' : 'Create answer code'}
                </button>
              </div>

              {generatedAnswerCode && (
                <div className="p2p-step">
                  <span className="p2p-step-label">Step 2: Send this answer code back</span>
                  <div className="p2p-code-box">
                    <textarea
                      readOnly
                      rows={3}
                      className="p2p-textarea"
                      value={generatedAnswerCode}
                      aria-label="Generated answer code"
                    />
                    <button
                      type="button"
                      className="btn btn-secondary micro-squish"
                      onClick={() => void handleCopyP2pCode('answer', generatedAnswerCode)}
                    >
                      <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                        {p2pCopied === 'answer' ? 'check' : 'content_copy'}
                      </span>
                      <span>{p2pCopied === 'answer' ? 'Copied!' : 'Copy answer code'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {directP2p.peers.length > 0 && (
            <div className="p2p-peers-section">
              <span className="p2p-step-label">Direct peers ({directP2p.peers.length})</span>
              <ul className="p2p-peers-list" role="list">
                {directP2p.peers.map((peer) => (
                  <li key={peer.peerId} className="p2p-peer-row">
                    <span
                      className={peer.state === 'connected' ? 'dot sm online' : 'dot sm warning'}
                      aria-hidden="true"
                    />
                    <span className="p2p-peer-name">{peer.name}</span>
                    <span className="p2p-peer-state">{peer.state}</span>
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      onClick={() => directP2p.disconnectPeer(peer.peerId)}
                    >
                      Disconnect
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </dialog>
      {pipContainer && createPortal(popoutHudElement, pipContainer)}

      <nav className="mobile-action-bar" aria-label="Quick stand-up controls">
        {snapshot.session.mode === 'live' && activeTopic ? (
          <>
            {isCurrentSpeaker && (
              <button
                type="button"
                className="btn btn-primary mobile-bar-primary micro-squish"
                onClick={actions.passStickNext}
              >
                <span>{upNextTopics.length > 0 ? 'Pass stick' : 'Finish topic'}</span>
                <span className="material-symbols-outlined icon-md" aria-hidden="true">
                  {upNextTopics.length > 0 ? 'arrow_forward' : 'check_circle'}
                </span>
              </button>
            )}
            <button
              type="button"
              className={
                hasVotedToMoveOn
                  ? `btn btn-warning active ${isCurrentSpeaker ? 'mobile-bar-vote' : 'mobile-bar-primary'} micro-squish`
                  : `btn btn-warning ${isCurrentSpeaker ? 'mobile-bar-vote' : 'mobile-bar-primary'} micro-squish`
              }
              aria-pressed={hasVotedToMoveOn}
              onClick={actions.toggleMoveOnVote}
            >
              {isCurrentSpeaker
                ? `Wrap (${validMoveOnVotes.length}/${voteThreshold})`
                : `Vote to wrap up (${validMoveOnVotes.length}/${voteThreshold})`}
            </button>
            <button
              type="button"
              className="mobile-bar-add micro-squish"
              aria-label="Add topic"
              onClick={handleJumpToComposer}
            >
              <span className="material-symbols-outlined icon-md" aria-hidden="true">
                add
              </span>
            </button>
          </>
        ) : snapshot.queuedTopics.length > 0 ? (
          <>
            <button
              type="button"
              className="btn btn-primary mobile-bar-primary micro-squish"
              onClick={actions.startLiveMode}
            >
              <span className="material-symbols-outlined icon-md" aria-hidden="true">
                play_arrow
              </span>
              <span>Start stand-up</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary mobile-bar-secondary micro-squish"
              onClick={handleJumpToComposer}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                add
              </span>
              <span>Add topic</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary mobile-bar-primary micro-squish"
            onClick={handleJumpToComposer}
          >
            <span className="material-symbols-outlined icon-md" aria-hidden="true">
              add
            </span>
            <span>Add your first topic</span>
          </button>
        )}
      </nav>
    </div>
  );
}
