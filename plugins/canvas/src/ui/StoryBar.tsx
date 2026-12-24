import { ChevronLeftIcon, ChevronRightIcon } from "./icons.tsx";

/** Walks the steps an agent numbered, one at a time. `at` is -1 before the first. */
export function StoryBar({ at, count, onGo }: { at: number; count: number; onGo: (step: number) => void }) {
  return (
    <div className="cv-group cv-story" role="group" aria-label="Story steps">
      <button type="button" className="cv-btn" aria-label="Previous step" title="Previous step — [" disabled={at <= 0} onClick={() => onGo(at - 1)}>
        <ChevronLeftIcon />
      </button>
      <span className="cv-story-at" aria-live="polite">
        {at < 0 ? `${count} steps` : `${at + 1} of ${count}`}
      </span>
      <button type="button" className="cv-btn" aria-label="Next step" title="Next step — ]" disabled={at >= count - 1} onClick={() => onGo(at + 1)}>
        <ChevronRightIcon />
      </button>
    </div>
  );
}
