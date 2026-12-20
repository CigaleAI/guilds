/**
 * The identity palette: every agent owns one of these colours. The avatar tile fills with it and
 * the agent's name is written in its paired text colour.
 */
export const identityTones = ["signal", "tide", "moss", "ochre", "rosewood", "dusk"] as const;

export type IdentityTone = (typeof identityTones)[number];

/** The hex stored on an agent for each tone. */
export const identityHex: Record<IdentityTone, string> = {
  signal: "#1fafd1",
  tide: "#4a8a9c",
  moss: "#7f9a5e",
  ochre: "#c08f55",
  rosewood: "#b8627f",
  dusk: "#8672a0",
};

/** Avatar fill with its ink initials. */
export const identityFill: Record<IdentityTone, string> = {
  signal: "bg-id-signal text-on-id",
  tide: "bg-id-tide text-on-id",
  moss: "bg-id-moss text-on-id",
  ochre: "bg-id-ochre text-on-id",
  rosewood: "bg-id-rosewood text-on-id",
  dusk: "bg-id-dusk text-on-id",
};

/** Text colour for an agent's name, readable on paper and surface in both themes. */
export const identityText: Record<IdentityTone, string> = {
  signal: "text-id-signal-t",
  tide: "text-id-tide-t",
  moss: "text-id-moss-t",
  ochre: "text-id-ochre-t",
  rosewood: "text-id-rosewood-t",
  dusk: "text-id-dusk-t",
};

/** A soft ground in the identity colour, such as a person's message bubble. */
export const identityTint: Record<IdentityTone, string> = {
  signal: "bg-id-signal-tint",
  tide: "bg-id-tide-tint",
  moss: "bg-id-moss-tint",
  ochre: "bg-id-ochre-tint",
  rosewood: "bg-id-rosewood-tint",
  dusk: "bg-id-dusk-tint",
};

/** The colour agents stored for each tone before this palette, of the same hue. */
const earlierHex: Record<IdentityTone, string> = {
  signal: "#3b82f6",
  tide: "#14b8a6",
  moss: "#a3e635",
  ochre: "#fbbf24",
  rosewood: "#ff4d8d",
  dusk: "#7c5cff",
};

function rgbOf(hex: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) return null;
  return [parseInt(match[1] ?? "0", 16), parseInt(match[2] ?? "0", 16), parseInt(match[3] ?? "0", 16)];
}

/** Perceptual colour distance ("redmean"): good enough to pick the nearest of six colours. */
function distance([r1, g1, b1]: [number, number, number], [r2, g2, b2]: [number, number, number]): number {
  const mean = (r1 + r2) / 2;
  const [dr, dg, db] = [r1 - r2, g1 - g2, b1 - b2];
  return Math.sqrt((2 + mean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - mean) / 256) * db * db);
}

/** The palette tone a stored colour is, in this palette or the earlier one; none for any other hex. */
export function identityPresetOf(color: string): IdentityTone | undefined {
  const hex = color.trim().toLowerCase();
  return (
    identityTones.find((tone) => identityHex[tone] === hex) ??
    identityTones.find((tone) => earlierHex[tone] === hex)
  );
}

/** The identity tone for an agent's stored colour; any other hex takes the nearest palette colour. */
export function identityToneOf(color: string): IdentityTone {
  const exact = identityPresetOf(color);
  if (exact) return exact;
  const hex = color.trim().toLowerCase();
  const rgb = rgbOf(hex);
  if (!rgb) return "dusk";
  let nearest: IdentityTone = "dusk";
  let best = Infinity;
  for (const tone of identityTones) {
    const toneRgb = rgbOf(identityHex[tone]);
    const gap = toneRgb ? distance(rgb, toneRgb) : Infinity;
    if (gap < best) {
      best = gap;
      nearest = tone;
    }
  }
  return nearest;
}

/**
 * The hex an agent's mascot is drawn in: a palette colour's current hex, any other valid hex as
 * stored, and the nearest tone's hex for text that is not a colour.
 */
export function identityDrawHex(color: string): string {
  const preset = identityPresetOf(color);
  if (preset) return identityHex[preset];
  const hex = color.trim().toLowerCase();
  return rgbOf(hex) ? hex : identityHex[identityToneOf(hex)];
}

/** A person's tone: none until they choose a colour. */
export function personTone(color: string | null | undefined): IdentityTone | undefined {
  return color ? identityToneOf(color) : undefined;
}

/** Two-letter initials from a handle: the first two characters, upper-cased. */
export function initialsOf(name: string): string {
  return name.trim().slice(0, 2).toUpperCase();
}
