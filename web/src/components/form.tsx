import { useId, useState, type ReactNode } from "react"
import { EyeIcon, EyeOffIcon } from "lucide-react"

import { useOwner } from "@/components/owner"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"

export interface FieldSpec {
  name: string
  label: string
  /** `list` splits on commas and lines; `lines` keeps each line exactly as typed. */
  type?: "text" | "url" | "password" | "number" | "json" | "code" | "list" | "lines" | "select" | "checkbox" | "switch" | "datetime-local"
  /** A hint may depend on the values of the form, so it can be a function of them. */
  hint?: ReactNode | ((values: Record<string, unknown>) => ReactNode)
  value?: unknown
  required?: boolean
  placeholder?: string
  options?: { value: string; label: string }[]
  autoComplete?: string
  inputMode?: "numeric"
  pattern?: string
  min?: number
  max?: number
  minLength?: number
  maxLength?: number
  /** Hides the field, and drops its value, until the form state matches. */
  when?: (values: Record<string, unknown>) => boolean
  /** Shows a switch or checkbox as locked. */
  disabled?: boolean
}

export const initialValues = (fields: FieldSpec[]): Record<string, unknown> =>
  Object.fromEntries(fields.map((field) => [field.name, initial(field)]))

const initial = (field: FieldSpec): unknown => {
  if (field.type === "checkbox" || field.type === "switch") return !!field.value
  if (field.type === "json") return field.value === undefined ? "" : JSON.stringify(field.value, null, 2)
  if (field.type === "list" || field.type === "lines") return ((field.value as string[]) ?? []).join("\n")
  return field.value === undefined || field.value === null ? (field.type === "select" ? (field.options?.[0]?.value ?? "") : "") : String(field.value)
}

function read(field: FieldSpec, value: unknown): unknown {
  if (field.type === "checkbox" || field.type === "switch") return value
  const text = String(value)
  if (field.type === "list") return text.split(/[\n,]/).map((item) => item.trim()).filter(Boolean)
  if (field.type === "lines") return text.split("\n").filter((line) => line.trim())
  if (!text.trim()) return undefined
  if (field.type === "number") return Number(text)
  if (field.type === "json") {
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`${field.label} is not valid JSON. Check quotes, commas and braces.`)
    }
  }
  return text
}

export function PasswordInput(props: React.ComponentProps<"input">) {
  const [visible, setVisible] = useState(false)
  return (
    <InputGroup>
      <InputGroupInput {...props} type={visible ? "text" : "password"} />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          size="icon-xs"
          aria-label={visible ? "Hide value" : "Show value"}
          aria-pressed={visible}
          onClick={() => setVisible(!visible)}
        >
          {visible ? <EyeOffIcon /> : <EyeIcon />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
}

/** `values` and `onChange` hand the state to the parent, which keeps input when the dialog changes its fields. */
export function Form({
  fields,
  submit,
  destructive,
  onSubmit,
  children,
  footer,
  values: given,
  onChange,
}: {
  fields: FieldSpec[]
  submit: string
  destructive?: boolean
  onSubmit: (values: any) => Promise<unknown>
  children?: (values: Record<string, unknown>) => ReactNode
  footer?: ReactNode
  values?: Record<string, unknown>
  onChange?: (name: string, value: unknown) => void
}) {
  const prefix = useId()
  const [own, setOwn] = useState<Record<string, unknown>>(() => initialValues(fields))
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const values = given ?? own
  const shown = fields.filter((field) => !field.when || field.when(values))
  const set = (name: string, value: unknown) => (onChange ? onChange(name, value) : setOwn((previous) => ({ ...previous, [name]: value })))

  async function handle(event: React.FormEvent) {
    event.preventDefault()
    setError("")
    setBusy(true)
    try {
      const data: Record<string, unknown> = {}
      for (const field of shown) {
        const value = read(field, values[field.name])
        if (value !== undefined) data[field.name] = value
      }
      await onSubmit(data)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={handle}>
      <FieldGroup>
        {shown.map((field) => {
          const id = `${prefix}-${field.name}`
          const common = {
            id,
            name: field.name,
            required: field.required,
            "aria-describedby": field.hint ? `${id}-hint` : undefined,
          }
          const text = {
            ...common,
            value: String(values[field.name] ?? ""),
            placeholder: field.placeholder,
            onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
              set(field.name, event.target.value),
          }
          const hint = field.hint && <FieldDescription id={`${id}-hint`}>{typeof field.hint === "function" ? field.hint(values) : field.hint}</FieldDescription>
          if (field.type === "checkbox" || field.type === "switch") {
            const Control = field.type === "checkbox" ? Checkbox : Switch
            return (
              <Field key={field.name} orientation="horizontal">
                <Control
                  {...common}
                  checked={!!values[field.name]}
                  disabled={field.disabled}
                  onCheckedChange={(checked: boolean | "indeterminate") => set(field.name, checked === true)}
                />
                <FieldContent>
                  <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
                  {hint}
                </FieldContent>
              </Field>
            )
          }
          return (
            <Field key={field.name}>
              <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
              {field.type === "select" ? (
                <NativeSelect {...text}>
                  {field.options?.map((option) => (
                    <NativeSelectOption key={option.value} value={option.value}>
                      {option.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ) : field.type === "json" || field.type === "code" || field.type === "list" || field.type === "lines" ? (
                <Textarea {...text} spellCheck={false} autoCapitalize="off" autoComplete="off" rows={field.type === "json" ? 5 : field.type === "code" ? 10 : 2} className="max-h-72 font-mono" />
              ) : field.type === "password" ? (
                <PasswordInput
                  {...text}
                  autoComplete={field.autoComplete ?? "off"}
                  minLength={field.minLength}
                  maxLength={field.maxLength}
                />
              ) : (
                <Input
                  {...text}
                  type={field.type ?? "text"}
                  autoComplete={field.autoComplete ?? "off"}
                  inputMode={field.inputMode}
                  pattern={field.pattern}
                  min={field.min}
                  max={field.max}
                  maxLength={field.maxLength}
                />
              )}
              {hint}
            </Field>
          )
        })}
        {children?.(values)}
        {error && <FieldError>{error}</FieldError>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {footer}
          <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={busy}>
            {busy && <Spinner />}
            {submit}
          </Button>
        </div>
      </FieldGroup>
    </form>
  )
}

/** Password, plus the authenticator code when the owner uses MFA. */
export function useOwnerFields(when?: FieldSpec["when"]): FieldSpec[] {
  const { mfa } = useOwner()
  const fields: FieldSpec[] = [
    { name: "password", label: "Owner password", type: "password", required: true, autoComplete: "current-password", when },
  ]
  if (mfa)
    fields.push({ name: "totp", label: "Authenticator code", required: true, inputMode: "numeric", autoComplete: "one-time-code", when })
  return fields
}
