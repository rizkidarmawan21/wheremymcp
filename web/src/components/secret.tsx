import { useDialogs } from "@/components/dialogs"
import { Code, CopyButton } from "@/components/page"
import { Button } from "@/components/ui/button"

/** Shows a one-time secret in a sticky dialog; closing it drops the value from the page. */
export function SaveSecret({ value, copy, children, done }: { value: string; copy: string; children?: React.ReactNode; done?: () => void }) {
  const { close } = useDialogs()
  return (
    <div className="space-y-4">
      <Code value={value} />
      {children}
      <div className="flex flex-wrap justify-end gap-2">
        <CopyButton text={value} label={copy} size="default" />
        <Button
          onClick={() => {
            close()
            done?.()
          }}
        >
          I saved it
        </Button>
      </div>
    </div>
  )
}
