import { Picker, Scroll, Text, View } from "nsh";
import { readFile, stat } from "fs/promises";
import { fileURLToPath } from "url";
import { t } from "nsh/i18n";
import type { Attach } from "../protocol/Attach";
import { IconKey } from "../settings/controls";
import { Icon, Image } from "../ui/kit";
import { radius, row, space, type } from "../ui/tokens";

/** One attachment waiting in the composer: what Core gets, and what the chip shows. */
export type Chip = { id: string; attach: Attach; name: string; url?: string };

/** Core's limit on one image, decoded. */
export const LIMIT = 5 * 1024 * 1024;
/** Core's limit on one WebSocket message (`MAX_WS_BYTES`); a send or create frame must stay under it. */
export const FRAME = 8 * 1024 * 1024;
/** Room for the frame's field names, id, method, session or folder and options around the text and attachments. */
const ENVELOPE = 4096;

/** The bytes of a frame that sends `text`, and those `chips` add to it; apart, so typing never measures the images again. */
export const textSize = (text: string) => Buffer.byteLength(JSON.stringify(text)) + ENVELOPE;
/** Whether a message of `text` beside `attached` bytes is past one frame; a text too short to be, at JSON's most of 6 bytes a character, is not measured. */
export const pastFrame = (text: string, attached: number) => attached + ENVELOPE + 2 + 6 * text.length > FRAME && attached + textSize(text) > FRAME;
export const attachSize = (chips: readonly Chip[]) => Buffer.byteLength(JSON.stringify(chips.map((c) => c.attach)));
/** The most images one message carries. */
export const IMAGES = 8;
let seq = 0;

export const imageCount = (chips: readonly Chip[]) => chips.filter((c) => c.attach.kind === "image").length;

/** A file in the session folder, attached by its relative path. */
export const fileChip = (path: string): Chip => ({ id: `f${++seq}`, attach: { kind: "file", path }, name: path });

/** An enabled skill, attached by name. */
export const skillChip = (name: string): Chip => ({ id: `k${++seq}`, attach: { kind: "skill", name }, name });

/** Shows the photo picker for the images `have` leaves room for and reads each; one too large, past the frame with `text`, or unreadable is reported by name. `live` says whether the session is still there once the picker returns. */
export async function pickImages(text: string, have: () => readonly Chip[], live: () => boolean, add: (chip: Chip) => void, fail: (message: string) => void) {
  const picked = await Picker.pickImages({ multiple: true, limit: IMAGES - imageCount(have()), maxDimension: 2048 });
  if (!live()) {
    console.error(`composer: ${picked.length} picked images dropped, their session is gone`);
    return;
  }
  await addImages(picked.map((p) => p.file), text, have, live, add, fail);
}

/** Reads each image and adds it, `have` telling what is attached by then; one too many, too large, past the frame with `text`, or unreadable is reported by name. */
export async function addImages(files: readonly File[], text: string, have: () => readonly Chip[], live: () => boolean, add: (chip: Chip) => void, fail: (message: string) => void) {
  for (const file of files) {
    if (imageCount(have()) >= IMAGES) return fail(t("composer.attach.count", { n: IMAGES }));
    if (file.size > LIMIT) {
      console.error(`composer: image ${file.name} is ${file.size} bytes`);
      fail(t("composer.attach.too_large", { name: file.name }));
      continue;
    }
    try {
      const data = Buffer.from(await file.arrayBuffer()).toString("base64");
      if (!live()) {
        console.error(`composer: picked image ${file.name} dropped, its session is gone`);
        return;
      }
      const kept = have();
      if (imageCount(kept) >= IMAGES) return fail(t("composer.attach.count", { n: IMAGES }));
      const chip: Chip = { id: `i${++seq}`, attach: { kind: "image", mime: file.type, data, name: file.name }, name: file.name };
      const size = textSize(text) + attachSize([...kept, chip]);
      if (size > FRAME) {
        console.error(`composer: image ${file.name} would bring the message to ${size} bytes`);
        fail(t("composer.attach.total", { name: file.name }));
        continue;
      }
      add({ ...chip, url: URL.createObjectURL(file) });
    } catch (e) {
      console.error(`composer: reading image ${file.name} failed: ${e}`);
      fail(t("composer.attach.failed", { name: file.name }));
    }
  }
}

const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The part of `path` under `dir`, with forward slashes; null outside it. `fold`: case tells no two paths apart, as on Windows. */
export function within(dir: string, path: string, fold: boolean): string | null {
  const plain = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const [d, p] = [plain(dir), plain(path)];
  const same = (s: string) => (fold ? s.toLowerCase() : s);
  return same(p).startsWith(`${same(d)}/`) ? p.slice(d.length + 1) : null;
}

/** Files of this computer the user pasted or dropped, by URL: images to attach, and the paths under `dir`, a folder's ending in "/", to name in the text; any other is reported. */
export async function localFiles(uris: readonly string[], dir: string | null, fold: boolean, fail: (message: string) => void): Promise<{ images: File[]; paths: string[] }> {
  const [images, paths]: [File[], string[]] = [[], []];
  for (const uri of uris) {
    const path = fileURLToPath(uri);
    const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
    try {
      const at = await stat(path);
      const mime = at.isDirectory() ? undefined : TYPES[name.split(".").at(-1)!.toLowerCase()];
      const inside = dir === null ? null : within(dir, path, fold);
      if (mime && at.size > LIMIT) fail(t("composer.attach.too_large", { name }));
      else if (mime) images.push(new File([await readFile(path)], name, { type: mime }));
      else if (inside !== null) paths.push(at.isDirectory() ? `${inside}/` : inside);
      else fail(t("composer.attach.outside", { name }));
    } catch (e) {
      console.error(`composer: reading ${path} failed: ${e}`);
      fail(t("composer.attach.failed", { name }));
    }
  }
  return { images, paths };
}

/** The attachments over the input: a thumbnail or a file mark, the name, and a remove key. */
export function Chips(props: { items: () => readonly Chip[]; disabled: () => boolean; onRemove: (id: string) => void; room: () => number }) {
  return (
    <Scroll testID="composer-attachments" style={{ flexShrink: 1, maxHeight: Math.max(row.control, props.room()) }} contentStyle={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
      <Each of={props.items()} key={(c) => c.id}>
        {(chip) => (
          <View
            testID={`attachment:${chip().name}`}
            class="bg-muted"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space(1),
              height: row.control,
              maxWidth: "100%",
              paddingLeft: chip().url ? space(0.5) : space(2),
              borderRadius: radius.control,
            }}
          >
            {chip().url ? (
              <Image src={chip().url!} accessibilityLabel={chip().name} style={{ width: row.control - space(1.5), height: row.control - space(1.5), borderRadius: radius.key }} />
            ) : (
              <Icon glyph="file" size="small" variant="muted" label={null} />
            )}
            <Text class="text-foreground" style={{ flexShrink: 1, fontSize: type.small.size, lineHeight: type.small.line, numberOfLines: 1 }}>
              {chip().name}
            </Text>
            <IconKey testID={`attachment-remove:${chip().name}`} glyph="close" label={t("composer.attach.remove", { name: chip().name })} disabled={props.disabled()} onPress={() => props.onRemove(chip().id)} />
          </View>
        )}
      </Each>
    </Scroll>
  );
}
