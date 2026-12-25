import { mount, Text, token, View } from "nsh";
import { TextView } from "./kit";

/** One line and five of the app's font at each weight and line height, as plain text and as the conversation's text view: `<how>-<weight>-<line>/<lines>`. */
mount(() => (
  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start" }}>
    {(["text", "view"] as const).flatMap((how) =>
      ([400, 500, 700] as const).flatMap((fontWeight) =>
        [16, 20].flatMap((lineHeight) =>
          [1, 5].map((n) => {
            const style = { fontFamily: token("font-sans"), fontSize: 13, fontWeight, lineHeight } as const;
            const lines = Array.from({ length: n }, () => "Verify 签名");
            return (
              <View testID={`${how}-${fontWeight}-${lineHeight}/${n}`} style={{ width: 90 }}>
                {how === "text" ? <Text style={style}>{lines.join("\n")}</Text> : <TextView markdown={lines.join("  \n")} styles={{ root: style }} />}
              </View>
            );
          }),
        ),
      ),
    )}
  </View>
));
