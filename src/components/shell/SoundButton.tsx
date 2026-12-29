import { Music2, Volume2, VolumeX } from "lucide-react";

/** What the player hears. In the winter theme the button steps through all three. */
export type SoundState = "music" | "on" | "muted";

const LOOK = {
  music: { label: "On with music", Icon: Music2, tone: "text-emerald" },
  on: { label: "On", Icon: Volume2, tone: "text-emerald" },
  muted: { label: "Muted", Icon: VolumeX, tone: "text-danger" },
} as const;

export function SoundButton({ state, onPress, testId }: {
  readonly state: SoundState;
  readonly onPress: () => void;
  readonly testId?: string;
}) {
  const { label, Icon, tone } = LOOK[state];
  return (
    <button
      type="button"
      onClick={onPress}
      aria-label={`Sound: ${label}`}
      title={`Sound: ${label}`}
      data-sfx="none"
      data-testid={testId}
      className="tactile-press inline-flex h-11 min-w-11 items-center justify-center rounded-control border border-line-strong bg-raised px-2.5 text-fg-secondary hover:text-fg"
    >
      <Icon className={`h-4 w-4 ${tone}`} aria-hidden="true" />
    </button>
  );
}
