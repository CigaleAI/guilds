import { useId, useState, type ComponentProps } from "react";
import { cn } from "../../cn";
import { Field, FieldTextarea } from "../../primitives/Field";
import { describedBy, FormField, type FormFieldText } from "./FormField";

export type TextAreaFieldProps = ComponentProps<"textarea"> &
  FormFieldText & {
    /** Mono for markdown and prompts the agents read; sans for prose people read. */
    font?: "mono" | "sans";
    tone?: "paper" | "well" | "surface";
    /** Grow to fit the text, from `rows` up, instead of scrolling inside them. */
    grow?: boolean;
    /** Show characters used against `maxLength` under the field. */
    showCount?: boolean;
    /** Classes for the field frame; `className` styles the whole row. */
    fieldClassName?: string;
  };

const maxFallbackRows = 24;

/**
 * The rows a text needs, for a browser that does not size a textarea to its content: its lines,
 * a long one counted as the several it wraps to.
 */
function rowsFor(text: string, least: number): number {
  let rows = 0;
  for (const line of text.split("\n")) rows += Math.max(1, Math.ceil(line.length / 80));
  return Math.min(Math.max(rows, least), maxFallbackRows);
}

/** A labelled multi-line input, such as a guild's markdown description, with hint, count and error. */
export function TextAreaField({
  label,
  aside,
  hint,
  error,
  font = "mono",
  tone = "paper",
  grow = false,
  showCount = false,
  fieldClassName,
  className,
  id,
  rows = 4,
  style,
  value,
  defaultValue,
  maxLength,
  onChange,
  ...props
}: TextAreaFieldProps) {
  const autoId = useId();
  const areaId = id ?? autoId;
  const [typed, setTyped] = useState(() => String(defaultValue ?? ""));
  const text = value !== undefined ? String(value) : typed;
  const length = text.length;
  const count = showCount && maxLength !== undefined ? { length, max: maxLength } : undefined;
  return (
    <FormField
      controlId={areaId}
      label={label}
      aside={aside}
      hint={hint}
      error={error}
      {...(count ? { count } : {})}
      className={className}
    >
      <Field
        shape="area"
        tone={tone}
        invalid={Boolean(error)}
        className={cn(
          "px-3.5 py-3",
          font === "sans" && "font-sans text-md",
          fieldClassName,
        )}
      >
        <FieldTextarea
          id={areaId}
          rows={grow ? rowsFor(text, rows) : rows}
          className={grow ? "field-sizing-content" : undefined}
          style={grow ? { minHeight: `${rows}lh`, ...style } : style}
          value={value}
          defaultValue={defaultValue}
          maxLength={maxLength}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(areaId, { hint, error, counted: Boolean(count) })}
          onChange={(event) => {
            setTyped(event.currentTarget.value);
            onChange?.(event);
          }}
          {...props}
        />
      </Field>
    </FormField>
  );
}
