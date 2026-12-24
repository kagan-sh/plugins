import { useState } from "react";

import type { Check, Given, Result } from "../../cards.ts";

type Tried = { works: boolean; note: string };

/** Things for the person to try. Each one works or is broken, and a broken one can say how. */
export function CheckList({ card, onAnswer }: { card: Check; onAnswer: (given: Given) => Promise<boolean> }) {
  const [tried, setTried] = useState<Record<number, Tried>>({});
  const [sending, setSending] = useState(false);
  const count = Object.keys(tried).length;
  const mark = (item: number, works: boolean) =>
    setTried(({ [item]: was, ...rest }) => (was?.works === works ? rest : { ...rest, [item]: { works, note: was?.note ?? "" } }));
  const submit = async () => {
    if (sending) return;
    setSending(true);
    const results = Object.entries(tried).map(([item, { works, note }]): Result => ({ item: Number(item), works, ...(works || note.trim() === "" ? {} : { note: note.trim() }) }));
    if (!(await onAnswer({ results }))) setSending(false);
  };
  return (
    <fieldset className="cv-question" disabled={sending}>
      <legend className="cv-claim">{card.goal}</legend>
      <ol className="cv-checks">
        {card.items.map((item, i) => {
          const result = tried[i];
          return (
            <li key={i}>
              <span>
                {item.text}
                {item.how ? <span className="cv-card-note">{item.how}</span> : null}
              </span>
              <span className="cv-verdict" role="group" aria-label={item.text}>
                <button type="button" className="cv-works" aria-pressed={result?.works === true} onClick={() => mark(i, true)}>Works</button>
                <button type="button" className="cv-broken" aria-pressed={result?.works === false} onClick={() => mark(i, false)}>Broken</button>
              </span>
              {result?.works === false ? (
                <input
                  className="cv-field"
                  value={result.note}
                  maxLength={1000}
                  placeholder="What went wrong?"
                  aria-label={`What went wrong: ${item.text}`}
                  onChange={(event) => setTried({ ...tried, [i]: { ...result, note: event.target.value } })}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
      <div className="cv-dialog-actions cv-check-foot">
        <span className="cv-card-note">{count} of {card.items.length} tried</span>
        <button type="button" className="cv-primary" disabled={count === 0} onClick={() => void submit()}>
          {sending ? "Sending…" : "Send results"}
        </button>
      </div>
    </fieldset>
  );
}

export function CheckAnswered({ card, results }: { card: Check; results: Result[] }) {
  return (
    <>
      <p className="cv-claim">{card.goal}</p>
      <ul className="cv-plan">
        {card.items.map((item, i) => {
          const result = results.find((candidate) => candidate.item === i);
          const [state, mark, words] = result === undefined ? ["skipped", "–", "not tried"] : result.works ? ["done", "✓", "works"] : ["blocked", "✕", "broken"];
          return (
            <li key={i} className={`cv-step-${state}`}>
              <span className="cv-step-mark" role="img" aria-label={words}>{mark}</span>
              <span>
                {item.text}
                {result?.note ? <span className="cv-card-note">“{result.note}”</span> : null}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
