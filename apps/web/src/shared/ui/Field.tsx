import { useId } from 'react';
import type {
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';

interface BaseProps {
  label?: string;
  /** Validation message. Renders below the control and marks it invalid. */
  error?: string;
  hint?: string;
}

function Wrapper({
  label,
  error,
  hint,
  htmlFor,
  children,
}: BaseProps & { htmlFor: string; children: ReactNode }) {
  return (
    <div className="field">
      {label && <label htmlFor={htmlFor}>{label}</label>}
      {children}
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : (
        hint && <span className="field-hint">{hint}</span>
      )}
    </div>
  );
}

export type InputProps = BaseProps & InputHTMLAttributes<HTMLInputElement>;

export function Input({ label, error, hint, id, className = '', ...rest }: InputProps) {
  const auto = useId();
  const fieldId = id || auto;
  return (
    <Wrapper label={label} error={error} hint={hint} htmlFor={fieldId}>
      <input
        id={fieldId}
        className={`input ${error ? 'is-invalid' : ''} ${className}`.trim()}
        aria-invalid={error ? true : undefined}
        {...rest}
      />
    </Wrapper>
  );
}

export type SelectProps = BaseProps &
  SelectHTMLAttributes<HTMLSelectElement> & {
    options?: { value: string; label: string }[];
    /** Leading blank option, e.g. "All statuses". */
    placeholder?: string;
  };

export function Select({
  label,
  error,
  hint,
  id,
  options,
  placeholder,
  className = '',
  children,
  ...rest
}: SelectProps) {
  const auto = useId();
  const fieldId = id || auto;
  return (
    <Wrapper label={label} error={error} hint={hint} htmlFor={fieldId}>
      <select
        id={fieldId}
        className={`select ${error ? 'is-invalid' : ''} ${className}`.trim()}
        aria-invalid={error ? true : undefined}
        {...rest}
      >
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options?.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
        {children}
      </select>
    </Wrapper>
  );
}

export type TextareaProps = BaseProps & TextareaHTMLAttributes<HTMLTextAreaElement>;

export function Textarea({
  label,
  error,
  hint,
  id,
  className = '',
  ...rest
}: TextareaProps) {
  const auto = useId();
  const fieldId = id || auto;
  return (
    <Wrapper label={label} error={error} hint={hint} htmlFor={fieldId}>
      <textarea
        id={fieldId}
        className={`input ${error ? 'is-invalid' : ''} ${className}`.trim()}
        aria-invalid={error ? true : undefined}
        rows={rest.rows ?? 3}
        {...rest}
      />
    </Wrapper>
  );
}
