import { Picker, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { Attach } from "../protocol/Attach";
import { IconKey } from "../settings/controls";
import { Icon, Image } from "../ui/kit";
import { radius, row, space, type } from "../ui/tokens";

/** One attachment waiting in the composer: what Core gets, and what the chip shows. */
export type Chip = { id: string; attach: Attach; name: string; url?: string };

/** Core's limit on one image, decoded. */
const LIMIT = 5 * 1024 * 1024;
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
export async function pickImages(text: string, have: readonly Chip[], live: () => boolean, add: (chip: Chip) => void, fail: (message: string) => void) {
  const picked = await Picker.pickImages({ multiple: true, limit: IMAGES - imageCount(have), maxDimension: 2048 });
  if (!live()) {
    console.error(`composer: ${picked.length} picked images dropped, their session is gone`);
    return;
  }
  const kept = [...have];
  for (const { file } of picked) {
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
      const chip: Chip = { id: `i${++seq}`, attach: { kind: "image", mime: file.type, data, name: file.name }, name: file.name };
      const size = textSize(text) + attachSize([...kept, chip]);
      if (size > FRAME) {
        console.error(`composer: image ${file.name} would bring the message to ${size} bytes`);
        fail(t("composer.attach.total", { name: file.name }));
        continue;
      }
      kept.push(chip);
      add({ ...chip, url: URL.createObjectURL(file) });
    } catch (e) {
      console.error(`composer: reading image ${file.name} failed: ${e}`);
      fail(t("composer.attach.failed", { name: file.name }));
    }
  }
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
