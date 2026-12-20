import { Dices, Shuffle } from "lucide-react";
import { agentLook } from "../../../app/agents";
import {
  Button,
  Segmented,
  ToneSwatches,
  Avatar,
  identityDrawHex,
  identityHex,
  identityPresetOf,
  Icon,
  TextField,
} from "@guildsrun/ui";
/** Mascot sets the orchestrator draws; an agent's shape is `<set>:<seed>`. */
const avatarSets = [
  { value: "critters", label: "Critters" },
  { value: "cameo", label: "Cameo" },
  { value: "clay", label: "Clay" },
  { value: "cutouts", label: "Cutouts" },
  { value: "voxel-bot", label: "Voxel bots" },
  { value: "bottts-neutral", label: "Bottts" },
] as const;

const seedAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomSeed(length = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => seedAlphabet[byte % seedAlphabet.length]).join("");
}

function setOf(shape: string): string {
  const text = shape.trim().toLowerCase();
  if (!text) return "";
  const colon = text.indexOf(":");
  if (colon > 0) return text.slice(0, colon);
  const styles = [...avatarSets].map((item) => item.value).sort((a, b) => b.length - a.length);
  for (const style of styles) {
    if (text.startsWith(`${style}-`)) return style;
  }
  return "clay";
}

const hexColor = /^#[0-9a-f]{6}$/i;

/** What is wrong with a typed agent colour; nothing for a six-digit hex such as `#1fafd1`. */
export function avatarColorError(color: string): string | undefined {
  return hexColor.test(color.trim())
    ? undefined
    : "Enter a colour as # and six hex digits, such as #1fafd1";
}

function hexOfHsl(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const value = lightness - (chroma / 2) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/** A random mid-tone colour that is neither a palette colour nor `current`. */
export function randomAvatarColor(current: string): string {
  for (;;) {
    const [hue = 0, saturation = 0, lightness = 0] = crypto.getRandomValues(new Uint16Array(3));
    const hex = hexOfHsl(hue % 360, 0.45 + (saturation % 26) / 100, 0.42 + (lightness % 17) / 100);
    if (hex !== current.trim().toLowerCase() && !identityPresetOf(hex)) return hex;
  }
}

type AvatarPickerProps = {
  name: string;
  shape: string;
  color: string;
  onChange: (look: { shape: string; color: string }) => void;
};

/**
 * The agent's mascot: a set, a random variant within it, and its colour: one of the six identity
 * colours, a random one, or any hex typed or picked.
 */
export function AvatarPicker({ name, shape, color, onChange }: AvatarPickerProps) {
  const look = agentLook({ avatar_shape: shape, avatar_color: color });
  const set = setOf(shape);
  const colorError = avatarColorError(color);

  return (
    <div className="flex flex-wrap items-start gap-5">
      <Avatar name={name} size={64} {...look} />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            label="Mascot set"
            size="sm"
            value={set}
            onValueChange={(next) => onChange({ shape: `${next}:${randomSeed()}`, color })}
            options={avatarSets}
          />
          <Button
            variant="ghost"
            size="sm"
            disabled={!set}
            onClick={() => onChange({ shape: `${set}:${randomSeed()}`, color })}
          >
            <Icon icon={Shuffle} size={14} />
            Another variant
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ToneSwatches
            label="Colour"
            value={colorError ? undefined : identityPresetOf(color)}
            onValueChange={(next) => {
              if (next) onChange({ shape, color: identityHex[next] });
            }}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange({ shape, color: randomAvatarColor(color) })}
          >
            <Icon icon={Dices} size={14} />
            Random colour
          </Button>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <input
            type="color"
            aria-label="Pick a custom colour"
            title="Pick a custom colour"
            value={identityDrawHex(color)}
            onChange={(event) => onChange({ shape, color: event.currentTarget.value })}
            className="mt-6 h-8 w-10 cursor-pointer rounded-md bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          />
          <TextField
            tone="surface"
            label="Custom colour"
            mono
            autoComplete="off"
            spellCheck={false}
            maxLength={7}
            placeholder="#1fafd1"
            value={color}
            onChange={(event) => onChange({ shape, color: event.currentTarget.value })}
            {...(colorError ? { error: colorError } : {})}
            className="w-40"
          />
        </div>
      </div>
    </div>
  );
}
