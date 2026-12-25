import { platform } from "nsh";
import { Input as Plain, type InputProps } from "nsh/base";

/** NSH's text input that on desktop leaves what is typed as it is: with the system's corrections on, macOS turns a prompt's straight quotes and -- into curly ones and a dash. A field without capitals holds an address or code, and is left alone on phones too. */
export function Input(props: InputProps) {
  return <Plain {...props} autoCorrect={!platform.desktop && props.autoCapitalize !== "none"} />;
}
