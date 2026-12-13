import { useDiscovery, useDiscoveryState } from './DiscoveryContext';
import { hostOfOrigin, type DiscoveryRuntime } from './runtime';
import { useEndpointChoice } from './useEndpointChoice';

/**
 * The visible notice of a move between endpoint origins (rule web-navigate): that the Reader is moving, whether the
 * window of the other origin has the drafts, that the other origin needs its own sign-in, and what arrived in a
 * window opened for a handoff. Nothing is hidden: a move the browser would not open without a tap asks for one.
 */
export function HandoffNotice() {
  const { runtime } = useDiscovery();
  if (!runtime) return null;
  return <Notice runtime={runtime} />;
}

function Notice({ runtime }: { runtime: DiscoveryRuntime }) {
  const { notice, importedDrafts } = useDiscoveryState();
  const choice = useEndpointChoice(runtime.monitor);
  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';
  // Once an endpoint has been chosen, losing every one is said at once; before the first probe nothing is claimed.
  const none = choice.choice !== null && choice.noEndpoint;
  if (!notice && importedDrafts.length === 0 && !none) return null;
  return (
    <section className="update-banner handoff-notice" role="status" aria-label="Endpoint change">
      {notice?.phase === 'moving' && <p className="update-text">Moving to {hostOfOrigin(notice.origin)}. Your drafts go with you; a send that has no outcome yet is not sent again.</p>}
      {notice?.phase === 'tap' && (
        <>
          <p className="update-text">This Backend is no longer the best one to use. Open {hostOfOrigin(notice.origin)} to continue there with your drafts. You will need to sign in there.</p>
          <div className="update-actions">
            <button type="button" className="btn" onClick={() => runtime.retryMove()}>
              Open {hostOfOrigin(notice.origin)}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => runtime.dismissNotice()}>
              Stay here
            </button>
          </div>
        </>
      )}
      {notice?.phase === 'moved' && (
        <>
          <p className="update-text">Continued in another window at {hostOfOrigin(notice.origin)}. Sign in there if you are asked to. A send that had no outcome yet was not sent again.</p>
          <button type="button" className="btn btn-secondary" onClick={() => runtime.dismissNotice()}>
            Dismiss
          </button>
        </>
      )}
      {notice?.phase === 'failed' && (
        <>
          <p className="update-text">Could not hand your drafts over to {hostOfOrigin(notice.origin)}. They are still here and nothing was sent.</p>
          <div className="update-actions">
            <button type="button" className="btn" onClick={() => runtime.retryMove()}>
              Try again
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => runtime.dismissNotice()}>
              Dismiss
            </button>
          </div>
        </>
      )}
      {notice?.phase === 'arrived' && (
        <>
          <p className="update-text">
            Continued from {notice.origin ? hostOfOrigin(notice.origin) : 'another Backend'}.
            {notice.drafts > 0 && ` ${notice.drafts} ${notice.drafts === 1 ? 'draft' : 'drafts'} came with you.`}
            {notice.uncertain > 0 && ` ${notice.uncertain} ${notice.uncertain === 1 ? 'send has' : 'sends have'} no outcome yet; nothing was sent again here, and they stay tied to the Backend they were first sent to.`}
          </p>
          <button type="button" className="btn btn-secondary" onClick={() => runtime.dismissNotice()}>
            Dismiss
          </button>
        </>
      )}
      {!notice && none && <p className="update-text">No Backend can be reached. Your drafts are kept and nothing is sent.</p>}
      {importedDrafts.length > 0 && (
        <ul className="update-list" aria-label="Drafts from the other window">
          {importedDrafts.map((d) => (
            <li key={d.id}>
              <span className="handoff-draft">{d.text}</span>{' '}
              {canCopy && (
                <button type="button" className="btn btn-secondary" onClick={() => void navigator.clipboard.writeText(d.text)}>
                  Copy
                </button>
              )}{' '}
              <button type="button" className="btn btn-secondary" onClick={() => runtime.dismissDraft(d.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
