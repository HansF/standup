import { memo, useEffect, useRef, useState } from 'react';
import type { TopicRecord } from '../lib/standupStore';

const RUNNING_LONG_SECONDS = 300;
const MIN_POPOUT_HEIGHT = 200;
const MAX_POPOUT_HEIGHT = 640;

function formatTimer(startedAt: number | null, nowMs: number): { label: string; seconds: number } {
  if (!startedAt) return { label: '00:00', seconds: 0 };
  const seconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return {
    label: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
    seconds,
  };
}

interface PopoutHudProps {
  mode: 'queue' | 'live';
  activeTopic: TopicRecord | null;
  activeSpeakerHere: boolean;
  canPassStick: boolean;
  stickStartedAt: number | null;
  upNextTopics: TopicRecord[];
  finishedTopics: TopicRecord[];
  voteCount: number;
  voteThreshold: number;
  hasVoted: boolean;
  onlineCount: number;
  onStartStandup: () => void;
  onPassStick: () => void;
  onToggleVote: () => void;
  onSkipTopic: (topicId: string) => void;
  onPassStickTo: (topicId: string) => void;
  onClosePopout?: () => void;
}

export const PopoutHud = memo(function PopoutHud({
  mode,
  activeTopic,
  activeSpeakerHere,
  canPassStick,
  stickStartedAt,
  upNextTopics,
  finishedTopics,
  voteCount,
  voteThreshold,
  hasVoted,
  onlineCount,
  onStartStandup,
  onPassStick,
  onToggleVote,
  onSkipTopic,
  onPassStickTo,
  onClosePopout,
}: PopoutHudProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hudRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mode !== 'live' || !stickStartedAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [mode, stickStartedAt]);

  // Dynamically fit the pop-out window height to its current content (clamped to MIN..MAX).
  useEffect(() => {
    const el = hudRef.current;
    const win = el?.ownerDocument.defaultView;
    if (!el || !win || typeof win.resizeTo !== 'function') return;

    const fitWindow = () => {
      const listsEl = el.querySelector('.popout-lists') as HTMLElement | null;
      const upNextEl = el.querySelector('.popout-upnext-block') as HTMLElement | null;
      const doneEl = el.querySelector('.popout-done-block') as HTMLElement | null;

      let contentHeight = Math.ceil(el.scrollHeight) + 22;
      if (listsEl) {
        const nonListsHeight = el.offsetHeight - listsEl.offsetHeight;
        const neededListsHeight =
          (upNextEl ? upNextEl.scrollHeight : 0) +
          (doneEl ? doneEl.scrollHeight + 12 : 0);
        contentHeight = Math.ceil(nonListsHeight + neededListsHeight) + 28;
      }

      const maxAllowed = Math.min(
        MAX_POPOUT_HEIGHT,
        Math.max(MIN_POPOUT_HEIGHT, (win.screen?.availHeight || 800) - 120),
      );
      const desiredInner = Math.max(MIN_POPOUT_HEIGHT, Math.min(maxAllowed, contentHeight));
      const chromeHeight = Math.max(0, win.outerHeight - win.innerHeight);
      const targetOuter = desiredInner + chromeHeight;
      if (Math.abs(win.outerHeight - targetOuter) >= 6) {
        try {
          win.resizeTo(win.outerWidth || 356, targetOuter);
        } catch {
          // Ignore browsers that disallow programmatic resizeTo.
        }
      }
    };

    const rafId = win.requestAnimationFrame(fitWindow);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(fitWindow);
      ro.observe(el);
    }

    return () => {
      win.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [mode, activeTopic?.id, upNextTopics.length, finishedTopics.length]);

  const elapsed = formatTimer(stickStartedAt, nowMs);
  const isLong = elapsed.seconds >= RUNNING_LONG_SECONDS;
  const isWarning = voteCount > 0 || isLong;
  const fillPercent =
    voteCount > 0
      ? Math.min(100, Math.round((voteCount / voteThreshold) * 100))
      : Math.min(100, Math.round((elapsed.seconds / RUNNING_LONG_SECONDS) * 100));

  return (
    <div ref={hudRef} className="popout-hud">
      <header className="popout-hud-header">
        <div className="popout-hud-brand">
          <span className="popout-hud-dot" aria-hidden="true">
            <span className="material-symbols-outlined">graphic_eq</span>
          </span>
          <span className="popout-hud-title">Standup Stick</span>
          <span className="popout-hud-online">{onlineCount} online</span>
        </div>

        <div className="popout-hud-header-right">
          {mode === 'live' && activeTopic && (
            <span className={isLong ? 'popout-timer long' : 'popout-timer'}>
              <span className={isLong ? 'dot sm warning' : 'dot sm online'} aria-hidden="true" />
              {elapsed.label}
            </span>
          )}
          {onClosePopout && (
            <button
              type="button"
              className="popout-close-btn micro-squish"
              aria-label="Close mini window"
              onClick={onClosePopout}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                close
              </span>
            </button>
          )}
        </div>
      </header>

      {mode === 'live' && activeTopic ? (
        <section className="popout-hud-active" aria-label="Current talking stick">
          <div className="popout-speaker-row">
            <span className={activeSpeakerHere ? 'speaker-pill here' : 'speaker-pill away'}>
              <span className={activeSpeakerHere ? 'dot sm online' : 'dot sm'} aria-hidden="true" />
              <span>{activeTopic.authorName}</span>
            </span>
            {isLong && <span className="popout-long-tag">Running long</span>}
          </div>

          <h2 className="popout-topic">{activeTopic.text}</h2>

          <div className={isWarning ? 'vote-meter warning' : 'vote-meter'} aria-hidden="true">
            <div className="vote-meter-fill" style={{ width: `${fillPercent}%` }} />
          </div>

          <div className="popout-actions">
            {canPassStick && (
              <button
                type="button"
                className="btn btn-primary popout-btn-main micro-squish"
                onClick={onPassStick}
              >
                <span>{upNextTopics.length > 0 ? 'Pass stick' : 'Finish'}</span>
                <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                  {upNextTopics.length > 0 ? 'arrow_forward' : 'check_circle'}
                </span>
              </button>
            )}

            <button
              type="button"
              className={
                hasVoted
                  ? `btn btn-warning active ${canPassStick ? 'popout-btn-compact' : 'popout-btn-main'} micro-squish`
                  : `btn btn-warning ${canPassStick ? 'popout-btn-compact' : 'popout-btn-main'} micro-squish`
              }
              aria-pressed={hasVoted}
              onClick={onToggleVote}
            >
              {canPassStick ? `Wrap (${voteCount}/${voteThreshold})` : `Vote to wrap up (${voteCount}/${voteThreshold})`}
            </button>

            {canPassStick && (
              <button
                type="button"
                className="btn btn-tertiary-lg hover-sky popout-btn-compact micro-squish"
                title="Skip for later"
                onClick={() => onSkipTopic(activeTopic.id)}
              >
                Skip
              </button>
            )}
          </div>
        </section>
      ) : (
        <section className="popout-hud-active popout-idle" aria-label="Stand-up queue status">
          <p className="popout-idle-text">
            {upNextTopics.length > 0
              ? `${upNextTopics.length} topic${upNextTopics.length === 1 ? '' : 's'} ready for stand-up.`
              : 'No topics queued yet — add one in the main tab.'}
          </p>
          {upNextTopics.length > 0 && (
            <button
              type="button"
              className="btn btn-primary popout-btn-main micro-squish"
              onClick={onStartStandup}
            >
              <span className="material-symbols-outlined icon-sm" aria-hidden="true">
                play_arrow
              </span>
              <span>Start stand-up</span>
            </button>
          )}
        </section>
      )}

      <div className="popout-lists">
        <section className="popout-list-block popout-upnext-block" aria-label="Up next">
          <div className="popout-list-header">
            <span className="popout-list-title">Up next</span>
            <span className="popout-list-count">{upNextTopics.length}</span>
          </div>

          {upNextTopics.length === 0 ? (
            <p className="popout-list-empty">
              {activeTopic ? 'Last topic in the queue.' : 'Nothing queued yet.'}
            </p>
          ) : (
            <ol className="popout-items" role="list">
              {upNextTopics.map((topic, index) => (
                <li key={topic.id}>
                  {canPassStick ? (
                    <button
                      type="button"
                      className="popout-item-btn"
                      title={`Give talking stick to ${topic.authorName}`}
                      onClick={() => onPassStickTo(topic.id)}
                    >
                      <span className="popout-item-idx">#{index + 1}</span>
                      <span className="popout-item-content">
                        <span className="popout-item-author">{topic.authorName}</span>
                        <span className="popout-item-text">{topic.text}</span>
                      </span>
                      <span
                        className="material-symbols-outlined popout-item-arrow"
                        aria-hidden="true"
                      >
                        arrow_forward
                      </span>
                    </button>
                  ) : (
                    <div className="popout-item-row">
                      <span className="popout-item-idx">#{index + 1}</span>
                      <span className="popout-item-content">
                        <span className="popout-item-author">{topic.authorName}</span>
                        <span className="popout-item-text">{topic.text}</span>
                      </span>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>

        {finishedTopics.length > 0 && (
          <section className="popout-list-block popout-done-block" aria-label="Done">
            <div className="popout-list-header">
              <span className="popout-list-title">Done</span>
              <span className="popout-list-count muted">{finishedTopics.length}</span>
            </div>

            <ul className="popout-items popout-done-items" role="list">
              {finishedTopics.map((topic) => (
                <li key={topic.id} className="popout-done-row">
                  <span
                    className="material-symbols-outlined popout-done-icon"
                    aria-hidden="true"
                  >
                    {topic.status === 'parked' ? 'schedule' : 'check_circle'}
                  </span>
                  <span className="popout-item-content">
                    <span className="popout-item-author">{topic.authorName}</span>
                    <span className="popout-item-text">{topic.text}</span>
                  </span>
                  {topic.status === 'parked' && (
                    <span className="popout-parked-tag">Parked</span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
});
