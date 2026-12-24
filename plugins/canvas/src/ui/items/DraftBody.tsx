import { useRef, useState } from "react";

import { SAID_MAX, type Draft, type Given } from "../../cards.ts";
import { toast } from "../toast.tsx";

/** Words for the person to fix in place, copy and approve. Once approved they stay, to copy again. */
export function DraftBody({ card, onAnswer }: { card: Draft; onAnswer: (given: Given) => Promise<boolean> }) {
  const [text, setText] = useState(card.answer?.text ?? card.text);
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const approved = card.answer !== undefined;
  // The selected field copies itself, so the page needs no clipboard permission.
  const copy = () => {
    field.current?.focus();
    field.current?.select();
    if (document.execCommand("copy")) toast.info("Copied");
    else toast.error("Couldn't copy", "The words are selected. Copy them with the keyboard.");
  };
  const submit = async () => {
    setSending(true);
    if (!(await onAnswer({ text: text.trim() }))) setSending(false);
  };
  return (
    <fieldset className="cv-question" disabled={sending}>
      <legend className="cv-claim">{card.for}</legend>
      <textarea ref={field} className="cv-draft" rows={6} maxLength={SAID_MAX} aria-label={card.for} readOnly={approved} value={text} onChange={(event) => setText(event.target.value)} />
      <div className="cv-dialog-actions">
        <button type="button" className="cv-outline" onClick={copy}>Copy</button>
        <button type="button" className="cv-primary" disabled={approved || text.trim() === ""} onClick={() => void submit()}>
          {approved ? "Approved" : sending ? "Sending…" : "Looks good"}
        </button>
      </div>
    </fieldset>
  );
}
