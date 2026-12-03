import type { CSSProperties } from "react";

// OH's ProjectBadgePalette uses these pairs and the same hash. A full repository
// name and its checkout basename keep the same color, even as other projects come and go.
const pairs = [
  [0x573d0f, 0xf9be5c], [0x1d6792, 0x52b6f5], [0x1f723a, 0x5bc577],
  [0xa32172, 0xef81bc], [0x04258a, 0xc6d8fa], [0x125017, 0x8ae389],
  [0x2d5c57, 0x6ccdc2], [0xa33819, 0xf6896b], [0x6f5f30, 0xc5a95b],
  [0x681570, 0xf3acf9], [0x7b38b1, 0xc391f5], [0x40469f, 0xacb6e9],
  [0x0d3d3e, 0x4ef2f7], [0x793d4b, 0xdda9b3], [0x64120a, 0xfbcac2],
] as const;

export function projectColors(name: string) {
  const key = (name.split("/").filter(Boolean).at(-1) ?? name).trim().normalize("NFC").toLowerCase();
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(key)) hash = Math.imul(hash ^ byte, 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
  hash = (hash ^ (hash >>> 16)) >>> 0;
  const [light, dark] = pairs[hash % pairs.length]!;
  const shade = Math.floor(hash / pairs.length) % 4;
  const blend = (rgb: number, toward: number, level: number) => {
    const weight = level * 7;
    return "#" + [16, 8, 0].map((shift) => {
      const channel = (rgb >>> shift) & 255;
      return Math.round((channel * (100 - weight) + toward * weight) / 100).toString(16).padStart(2, "0");
    }).join("");
  };
  return {
    "--project-light": blend(light, 0, shade),
    "--project-dark": blend(dark, 255, shade),
    "--project-light-contrast": blend(light, 0, shade + 2),
    "--project-dark-contrast": blend(dark, 255, shade + 2),
  };
}

export function ProjectBadge({ name, label }: { name: string; label?: string }) {
  const shown = label || name.split("/").filter(Boolean).at(-1) || name;
  return <span className="c-project" title={name} style={projectColors(name) as CSSProperties}>{shown}</span>;
}
