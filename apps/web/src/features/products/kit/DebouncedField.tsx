import { useEffect, useRef, useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { Field } from '../../../components/ui/Field';

export interface DebouncedFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'value' | 'onChange' | 'defaultValue'> {
  label: string;
  /** The committed value. Give the component a new `key` to reset the typed text from outside. */
  value: string;
  /** Called 300 ms after the user stops typing, and at once on Enter. The text is trimmed. */
  onCommit: (value: string) => void;
  delayMs?: number;
  hint?: string;
}

/** A labelled text box that reports its value after a short pause (search boxes), so the server is not hit per keystroke. */
export function DebouncedField({ label, value, onCommit, delayMs = 300, hint, ...input }: DebouncedFieldProps) {
  const [text, setText] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitRef = useRef(onCommit);
  useEffect(() => {
    commitRef.current = onCommit;
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  const schedule = (next: string) => {
    setText(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => commitRef.current(next.trim()), delayMs);
  };

  return (
    <Field
      {...input}
      label={label}
      value={text}
      {...(hint ? { hint } : {})}
      onChange={(e) => schedule(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          clearTimeout(timer.current);
          commitRef.current(text.trim());
        }
      }}
    />
  );
}
