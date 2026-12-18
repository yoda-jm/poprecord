import { useState, type InputHTMLAttributes } from "react";

import { tr } from "../i18n";
const EYE =
  "M12 5C6.5 5 2.7 9.1 1.5 12c1.2 2.9 5 7 10.5 7s9.3-4.1 10.5-7C21.3 9.1 17.5 5 12 5zm0 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zm0-2.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z";
const EYE_OFF =
  "M3.3 2 2 3.3l3.2 3.2C3.3 7.9 2.1 9.9 1.5 12c1.2 2.9 5 7 10.5 7 1.9 0 3.6-.5 5.1-1.3l3.6 3.6 1.3-1.3zm8.7 14.5a4.5 4.5 0 0 1-4.2-6.2l1.9 1.9a2 2 0 0 0 2.6 2.6l1.9 1.9c-.7.5-1.4.8-2.2.8zM12 5c-1.4 0-2.7.3-3.9.8l2 2c.6-.2 1.2-.3 1.9-.3a4.5 4.5 0 0 1 4.5 4.5c0 .7-.1 1.3-.3 1.9l3.1 3.1c1.5-1.3 2.6-3 3.2-5-1.2-2.9-5-7-10.5-7z";

/** A password field with a button to show what was typed and hide it again. */
export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const [shown, setShown] = useState(false);
  return (
    <span className="password-field">
      <input {...props} type={shown ? "text" : "password"} />
      <button
        type="button"
        className="password-toggle"
        aria-label={shown ? tr("Masquer le mot de passe") : tr("Afficher le mot de passe")}
        aria-pressed={shown}
        title={shown ? tr("Masquer le mot de passe") : tr("Afficher le mot de passe")}
        onClick={() => setShown((x) => !x)}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d={shown ? EYE_OFF : EYE} fill="currentColor" />
        </svg>
      </button>
    </span>
  );
}
