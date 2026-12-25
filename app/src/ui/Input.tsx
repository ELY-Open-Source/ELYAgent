import { platform } from "nsh";
import { Input as Plain, type InputProps } from "nsh/base";

/** NSH's text input that on desktop leaves what is typed as it is: with the system's corrections on, macOS turns a prompt's straight quotes and -- into curly ones and a dash. */
export function Input(props: InputProps) {
  return <Plain {...props} autoCorrect={!platform.desktop} />;
}
