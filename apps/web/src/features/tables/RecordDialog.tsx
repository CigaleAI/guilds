import { ChevronDown, ChevronUp, TriangleAlert } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useAddRecord, useDeleteRecord, useUpdateRecord } from "../../api/queries/tables";
import type { Collection, CollectionRecord, Column } from "../../api/types/tables";
import { messageTime } from "../../app/format";
import {
  Button,
  Select,
  TextAreaField,
  TextField,
  Banner,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  toast,
  Icon,
  IconButton,
  type FormFieldText,
} from "@guildsrun/ui";
import { fieldText, fits, parseField, recordChanges, recordErrors } from "./values";
import { LatestChange, useOpenStepInAgent } from "../notes/LatestChange";

const unset = "__unset__";

type RecordFieldProps = {
  column: Column;
  text: string;
  onChange: (text: string) => void;
  error: string | undefined;
  disabled?: boolean;
  /** Free text grows to show all of it, where the field has the room. */
  grow?: boolean;
};

/** A column's field: a pick among its values, a text area for free text, or a typed input. */
export function RecordField({
  column,
  text,
  onChange,
  error,
  disabled = false,
  grow = false,
}: RecordFieldProps) {
  const label = column.required ? `${column.name} *` : column.name;
  const labels = { label, hint: column.description, ...(error ? { error } : {}) };
  if (column.type === "boolean" || (column.type === "text" && column.values?.length)) {
    return (
      <ChoiceField
        column={column}
        text={text}
        onChange={onChange}
        labels={labels}
        disabled={disabled}
      />
    );
  }
  if (column.type === "text") {
    return (
      <TextAreaField
        tone="surface"
        font="sans"
        rows={2}
        grow={grow}
        {...labels}
        value={text}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    );
  }
  return (
    <TypedField
      column={column}
      text={text}
      onChange={onChange}
      labels={labels}
      disabled={disabled}
    />
  );
}

type ChoiceFieldProps = {
  column: Column;
  text: string;
  onChange: (text: string) => void;
  labels: FormFieldText;
  disabled: boolean;
};

/** A boolean column, or a text column with allowed values: one of them, or not set. */
function ChoiceField({ column, text, onChange, labels, disabled }: ChoiceFieldProps) {
  const options =
    column.type === "boolean"
      ? [
          { value: "true", label: "true" },
          { value: "false", label: "false" },
        ]
      : (column.values ?? []).map((value) => ({ value, label: value }));
  return (
    <Select
      tone="surface"
      {...labels}
      value={text || unset}
      disabled={disabled}
      onValueChange={(value) => onChange(value === unset ? "" : value)}
      options={[{ value: unset, label: "(not set)" }, ...options]}
    />
  );
}

type TypedFieldProps = {
  column: Column;
  text: string;
  onChange: (text: string) => void;
  labels: FormFieldText;
  disabled: boolean;
};

/** A number, time or array column: an input of its type, an array's values comma-separated. */
function TypedField({ column, text, onChange, labels, disabled }: TypedFieldProps) {
  return (
    <TextField
      tone="surface"
      {...labels}
      mono={column.type !== "datetime"}
      type={
        column.type === "number" ? "number" : column.type === "datetime" ? "datetime-local" : "text"
      }
      step={column.type === "number" ? "any" : undefined}
      placeholder={
        column.type === "array"
          ? column.values?.length
            ? column.values.join(", ")
            : "a, b, c"
          : undefined
      }
      value={text}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  );
}

/** The notice after a record saves, naming the values the server says still do not fit. */
export function toastRecordSaved(recordId: number, warnings: readonly string[]) {
  toast({
    kind: warnings.length ? "warning" : "success",
    title: `Saved record #${recordId}`,
    ...(warnings.length ? { description: `Still not fitting: ${warnings.join("; ")}` } : {}),
  });
}

/** Stepping from the open record through the records of the view it was opened from. */
export type RecordStepping = {
  /** The record's place in the view, from 1, and how many records the view has. */
  position: number;
  total: number;
  /** Opens the record before or after; absent at an end of the view, and while one loads. */
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
};

type RecordDialogProps = {
  collection: Collection;
  /** The record to edit; "new" for a new one; null keeps the dialog closed. */
  record: CollectionRecord | "new" | null;
  /** Shows the record's place in its view, with buttons to the ones either side. */
  stepping?: RecordStepping | null;
  onClose: () => void;
};

/**
 * One record: a field per column, with who last changed it, to add, save or delete. A record
 * opened from a view steps to its neighbours, once it has no unsaved change.
 */
export function RecordDialog({ collection, record, stepping, onClose }: RecordDialogProps) {
  const [dirty, setDirty] = useState(false);
  const close = () => {
    setDirty(false);
    onClose();
  };
  const steps = record && record !== "new" ? (stepping ?? null) : null;
  return (
    <Dialog open={record !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent size="lg">
        {record ? (
          <RecordForm
            key={record === "new" ? "new" : `${record.id}:${record.version}`}
            collection={collection}
            record={record}
            stepped={Boolean(steps)}
            onDirtyChange={setDirty}
            onClose={close}
          />
        ) : null}
        {steps ? <RecordSteps stepping={steps} dirty={dirty} /> : null}
      </DialogContent>
    </Dialog>
  );
}

type RecordStepsProps = { stepping: RecordStepping; dirty: boolean };

/**
 * The record's place in its view and the buttons to its neighbours, beside the close button.
 * They sit after the form, so opening the dialog still focuses its first field.
 */
function RecordSteps({ stepping, dirty }: RecordStepsProps) {
  const { position, total, onPrevious, onNext } = stepping;
  return (
    <div className="absolute top-5 right-17 flex h-8 items-center gap-1">
      <span className="mr-1 text-sm text-muted max-sm:hidden" aria-live="polite">
        {dirty ? "Unsaved changes" : `${position} of ${total}`}
      </span>
      <IconButton
        icon={ChevronUp}
        label="Previous record"
        variant="surface"
        size={32}
        disabled={dirty || !onPrevious}
        onClick={onPrevious}
      />
      <IconButton
        icon={ChevronDown}
        label="Next record"
        variant="surface"
        size={32}
        disabled={dirty || !onNext}
        onClick={onNext}
      />
    </div>
  );
}

type RecordFormHeaderProps = {
  collection: Collection;
  record: CollectionRecord | "new";
  /** Leaves room beside the close button for the steps to the record's neighbours. */
  stepped: boolean;
};

/** Which record the form holds, and for a saved one who changed it last, when, and its version. */
function RecordFormHeader({ collection, record, stepped }: RecordFormHeaderProps) {
  if (record === "new") return <DialogHeader title="New record" description={collection.name} />;
  return (
    <DialogHeader
      className={
        stepped ? "group-data-closable/dialog:pr-36 sm:group-data-closable/dialog:pr-68" : undefined
      }
      title={`Record #${record.id}`}
      description={`${collection.name} · updated ${messageTime(record.updated_at)}${record.updated_by ? ` by ${record.updated_by}` : ""} · v${record.version}`}
    />
  );
}

type RecordFormProps = {
  collection: Collection;
  record: CollectionRecord | "new";
  stepped: boolean;
  /** Told whether any field differs from the record as it opened. */
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
};

function RecordForm({ collection, record, stepped, onDirtyChange, onClose }: RecordFormProps) {
  const creating = record === "new";
  const add = useAddRecord(collection.id);
  const update = useUpdateRecord(collection.id);
  const remove = useDeleteRecord(collection.id);
  const openInAgent = useOpenStepInAgent(undefined);
  const initial = Object.fromEntries(
    collection.columns.map((column) => [
      column.name,
      creating ? "" : fieldText(record[column.name], column),
    ]),
  );
  const [texts, setTexts] = useState<Record<string, string>>(initial);
  const [tried, setTried] = useState(false);

  const setText = (name: string, text: string) => {
    const next = { ...texts, [name]: text };
    setTexts(next);
    onDirtyChange(collection.columns.some((column) => next[column.name] !== initial[column.name]));
  };

  const parsed = collection.columns.map((column) => ({
    column,
    result: parseField(texts[column.name] ?? "", column),
  }));
  const errors = recordErrors(collection.columns, texts, initial);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (Object.keys(errors).length) return;
    if (creating) {
      const body = Object.fromEntries(
        parsed.flatMap(({ column, result }) =>
          "value" in result && result.value !== null ? [[column.name, result.value]] : [],
        ),
      );
      add.mutate(body, {
        onSuccess: ({ record: saved, merged }) => {
          toast({
            kind: "success",
            title: merged ? `Merged into record #${merged}` : `Added record #${saved.id}`,
          });
          onClose();
        },
      });
      return;
    }
    const body = recordChanges(collection.columns, texts, initial);
    if (!Object.keys(body).length) {
      onClose();
      return;
    }
    update.mutate(
      { recordId: record.id, body },
      {
        onSuccess: ({ warnings }) => {
          toastRecordSaved(record.id, warnings);
          onClose();
        },
      },
    );
  };

  const failure = add.error ?? update.error ?? remove.error;

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-col">
      <RecordFormHeader collection={collection} record={record} stepped={stepped} />
      <DialogBody>
        {!creating && record.display_path ? (
          <LatestChange
            displayPath={record.display_path}
            onOpenStep={(change) => {
              onClose();
              openInAgent(change);
            }}
          />
        ) : null}
        {collection.columns.map((column) => (
          <div key={column.name} className="flex flex-col gap-1">
            <RecordField
              column={column}
              text={texts[column.name] ?? ""}
              onChange={(text) => setText(column.name, text)}
              error={tried ? errors[column.name] : undefined}
              grow
            />
            {!creating && !fits(record[column.name], column) ? (
              <span className="flex items-center gap-1.5 text-xs text-t-ochre-fg">
                <Icon icon={TriangleAlert} size={14} />
                The stored value no longer fits this column.
              </span>
            ) : null}
          </div>
        ))}
        {failure ? (
          <Banner tone="error" title="Couldn't save the record">
            <span className="whitespace-pre-wrap">{failure.message}</span>
          </Banner>
        ) : null}
      </DialogBody>
      <DialogFooter>
        {!creating ? (
          <Button
            variant="danger"
            className="mr-auto"
            disabled={remove.isPending}
            onClick={() =>
              remove.mutate(record.id, {
                onSuccess: () => {
                  toast({ kind: "success", title: `Deleted record #${record.id}` });
                  onClose();
                },
              })
            }
          >
            Delete record
          </Button>
        ) : null}
        <DialogClose asChild>
          <Button variant="ghost">Cancel</Button>
        </DialogClose>
        <Button type="submit" disabled={add.isPending || update.isPending}>
          {creating ? "Add record" : "Save changes"}
        </Button>
      </DialogFooter>
    </form>
  );
}
