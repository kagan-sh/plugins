import { useState } from "react";

import { isComparing, SAID_MAX, type Answer, type Card, type Decision, type Given, type STEP_STATES } from "../../cards.ts";
import type { Theme } from "../../constants.ts";
import { CheckAnswered, CheckList } from "./CheckBody.tsx";
import { DraftBody } from "./DraftBody.tsx";
import { VisualBody } from "./VisualBody.tsx";

const STEP: Record<(typeof STEP_STATES)[number], { mark: string; words: string }> = {
  todo: { mark: "○", words: "to do" },
  doing: { mark: "▸", words: "in progress" },
  done: { mark: "✓", words: "done" },
  blocked: { mark: "!", words: "blocked" },
  skipped: { mark: "–", words: "skipped" },
};

function Plan({ card }: { card: Extract<Card, { type: "plan" }> }) {
  return (
    <>
      <ol className="cv-plan">
        {card.steps.map((step, i) => {
          const { mark, words } = STEP[step.state ?? "todo"];
          return (
            <li key={i} className={`cv-step-${step.state ?? "todo"}`}>
              <span className="cv-step-mark" role="img" aria-label={words}>{mark}</span>
              <span>
                {step.text}
                {step.note ? <span className="cv-card-note">{step.note}</span> : null}
              </span>
            </li>
          );
        })}
      </ol>
      {card.assumptions?.length ? (
        <div>
          <strong>Assumes</strong>
          <ul className="cv-assumptions">{card.assumptions.map((text, i) => <li key={i}>{text}</li>)}</ul>
        </div>
      ) : null}
    </>
  );
}

function Finding({ card }: { card: Extract<Card, { type: "finding" }> }) {
  return (
    <>
      <p className="cv-claim">{card.claim}</p>
      {card.evidence?.length ? (
        <ul className="cv-evidence">
          {card.evidence.map((entry, i) => (
            <li key={i}>
              <span className={`cv-tag cv-tag-${entry.kind}`}>{entry.kind === "observed" ? "Seen in output" : "Agent says, not checked"}</span> {entry.text}
            </li>
          ))}
        </ul>
      ) : (
        <p className="cv-card-note">No evidence given. Treat this as the agent's guess.</p>
      )}
    </>
  );
}

function Points({ option }: { option: Decision["options"][number] }) {
  const { pros = [], cons = [] } = option;
  if (pros.length + cons.length === 0) return null;
  return (
    <ul className="cv-points">
      {pros.map((text, i) => <li key={`pro ${i}`} className="cv-pro"><span role="img" aria-label="Good">+</span>{text}</li>)}
      {cons.map((text, i) => <li key={`con ${i}`} className="cv-con"><span role="img" aria-label="Bad">−</span>{text}</li>)}
    </ul>
  );
}

const CONFIDENCE = { low: "low: check this before you pick", medium: "medium", high: "high" };

function Question({ card, theme, onAnswer }: { card: Decision; theme: Theme; onAnswer: (given: Given) => Promise<boolean> }) {
  const [pick, setPick] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const picked = card.options.find((option) => option.id === pick);
  const recommended = card.options.find((option) => option.id === card.recommend);
  // A pick that cannot be undone, or that the agent is unsure of, takes a second press.
  const needsConfirm = picked?.reversible === false || card.confidence === "low";
  const ready = pick !== null || text.trim() !== "";
  const submit = async () => {
    if (!ready || sending) return;
    if (needsConfirm && !confirming) return setConfirming(true);
    setSending(true);
    const saved = await onAnswer({ ...(pick === null ? {} : { pick }), ...(text.trim() === "" ? {} : { text: text.trim() }) });
    if (!saved) setSending(false);
  };
  return (
    <fieldset className="cv-question" disabled={sending}>
      <legend className="cv-claim">{card.question}</legend>
      {card.blocking ? <span className="cv-tag cv-tag-warn">The agent is stopped until you answer</span> : null}
      <div className={isComparing(card) ? "cv-options cv-compare" : "cv-options"}>
        {card.options.map((option) => (
          <label key={option.id} className="cv-option">
            {option.show ? <div className="cv-option-show"><VisualBody html={option.show} theme={theme} /></div> : null}
            <input
              type="radio"
              checked={pick === option.id}
              onChange={() => {
                setPick(option.id);
                setConfirming(false);
              }}
            />
            <span>
              <strong>{option.label}</strong>
              {option.id === card.recommend ? <span className="cv-tag cv-tag-pick">Agent recommends</span> : null}
              {option.reversible === false ? <span className="cv-tag cv-tag-warn">Can't be undone</span> : null}
              {option.detail ? <span className="cv-card-note">{option.detail}</span> : null}
              <Points option={option} />
            </span>
          </label>
        ))}
      </div>
      {recommended ? <p className="cv-card-note">Why {recommended.label}: {card.why}</p> : null}
      <p className="cv-card-note">Agent's confidence: {CONFIDENCE[card.confidence ?? "medium"]}</p>
      <label className="cv-card-note">
        Something else, or a note with your pick
        <textarea
          rows={2}
          maxLength={SAID_MAX}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setConfirming(false);
          }}
        />
      </label>
      <div className="cv-dialog-actions">
        {confirming ? <button type="button" className="cv-outline" onClick={() => setConfirming(false)}>Back</button> : null}
        <button type="button" className="cv-primary" disabled={!ready} onClick={() => void submit()}>
          {sending ? "Sending…" : confirming ? `Yes, send: ${picked?.label ?? "my words"}` : "Send answer"}
        </button>
      </div>
    </fieldset>
  );
}

function Answered({ card, answer, theme }: { card: Decision; answer: Answer; theme: Theme }) {
  const chosen = card.options.find((option) => option.id === answer.pick);
  return (
    <>
      <p className="cv-claim">{card.question}</p>
      <p><strong>Answered:</strong> {chosen?.label ?? "in words"}</p>
      {chosen?.show ? <div className="cv-option-show"><VisualBody html={chosen.show} theme={theme} /></div> : null}
      {answer.text ? <p className="cv-card-note">“{answer.text}”</p> : null}
    </>
  );
}

/** A typed card in plain DOM and theme colors, so every kind looks the same each time and has real controls. */
export function CardBody({ card, theme, onAnswer }: { card: Card; theme: Theme; onAnswer: (given: Given) => Promise<boolean> }) {
  // The questions are keyed on what they ask, so an agent's small patch keeps a half-written answer.
  switch (card.type) {
    case "plan":
      return <Plan card={card} />;
    case "finding":
      return <Finding card={card} />;
    case "check":
      if (card.answer !== undefined) return <CheckAnswered card={card} results={card.answer.results} />;
      return <CheckList key={JSON.stringify([card.goal, card.items])} card={card} onAnswer={onAnswer} />;
    case "draft":
      return <DraftBody key={JSON.stringify([card.for, card.text, card.answer?.text])} card={card} onAnswer={onAnswer} />;
    case "decision":
      if (card.answer !== undefined) return <Answered card={card} answer={card.answer} theme={theme} />;
      return <Question key={`${card.question}|${card.options.map((option) => option.id).join()}`} card={card} theme={theme} onAnswer={onAnswer} />;
  }
}
