import { deflateSync } from "node:zlib";
import { colorHex, type Theme } from "../rendering/theme.js";
import { AGENT_TONE_TOKEN } from "./agent-tone.js";
import type { AgentTab } from "./agent-views.js";
import { closeArt, labelArt, type RailArt } from "./rail-art.js";

const FIRST_IMAGE_ID = 0xc1a100;
const imageIds = new Map<string, number>();
const PLACEHOLDER = "\u{10EEEE}";
const DIACRITICS = [0x305, 0x30d, 0x30e, 0x310, 0x312, 0x33d, 0x33e, 0x33f];

export interface RailImage {
  readonly color: string;
  readonly cells: readonly string[];
}

export interface RailGraphics {
  label(tab: AgentTab): RailImage;
  close(tab: AgentTab): RailImage;
}

function transmission(id: number, art: RailArt): string {
  const chunks = deflateSync(art.pixels).toString("base64").match(/.{1,4096}/g)!;
  const header = `a=T,U=1,f=32,o=z,i=${id},s=${art.width},v=${art.height},c=${art.columns},r=${art.rows},`;
  return chunks
    .map((chunk, index) => `\x1b_G${index ? "" : header}q=2,m=${index < chunks.length - 1 ? 1 : 0};${chunk}\x1b\\`)
    .join("");
}

const diacritic = (index: number): string => String.fromCodePoint(DIACRITICS[index]!);

const placeholderCells = ({ columns, rows }: RailArt): readonly string[] =>
  Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, column) => PLACEHOLDER + diacritic(row) + diacritic(column)).join(""));

export function createRailGraphics(theme: Theme, write: (data: string) => void): RailGraphics {
  const uploaded = new Map<string, RailImage>();
  const chip = colorHex(theme.chip);
  const toneColor = (tab: AgentTab): string => colorHex(theme[AGENT_TONE_TOKEN[tab.tone]]);

  function upload(key: string, draw: () => RailArt): RailImage {
    const known = uploaded.get(key);
    if (known) return known;
    const id = imageIds.get(key) ?? FIRST_IMAGE_ID + imageIds.size;
    imageIds.set(key, id);
    const art = draw();
    write(transmission(id, art));
    const image = { color: `#${id.toString(16).padStart(6, "0")}`, cells: placeholderCells(art) };
    uploaded.set(key, image);
    return image;
  }

  return {
    label(tab) {
      const colors = { ink: toneColor(tab), chip: tab.active ? chip : undefined };
      return upload(`label ${tab.label} ${colors.ink} ${colors.chip}`, () => labelArt(tab.label, colors));
    },
    close(tab) {
      const ink = toneColor(tab);
      return upload(`close ${ink}`, () => closeArt({ ink, chip }));
    },
  };
}
