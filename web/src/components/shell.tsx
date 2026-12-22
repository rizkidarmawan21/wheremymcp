import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react"
import {
  ActivityIcon,
  ArchiveIcon,
  BotIcon,
  CableIcon,
  CircleStopIcon,
  HomeIcon,
  KeyRoundIcon,
  LogOutIcon,
  MoonIcon,
  PlayIcon,
  ServerIcon,
  SettingsIcon,
  ShieldIcon,
  SparklesIcon,
  StampIcon,
  SunIcon,
  UsersIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react"

import { attempt, useDialogs } from "@/components/dialogs"
import { useOwner } from "@/components/owner"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { api, v1 } from "@/lib/api"
import { useTheme } from "@/lib/theme"
import { ApprovalsPage } from "@/pages/approvals"
import { AuditPage } from "@/pages/audit"
import { BackupsPage } from "@/pages/backups"
import { ClientsPage } from "@/pages/clients"
import { ConnectionsPage } from "@/pages/connections"
import { ProfilesPage } from "@/pages/profiles"
import { SecurityPage } from "@/pages/security"
import { ServersPage } from "@/pages/servers"
import { SettingsPage } from "@/pages/settings"
import { SkillsPage } from "@/pages/skills"
import { ToolsPage } from "@/pages/tools"

const OverviewPage = lazy(() => import("@/pages/overview").then((module) => ({ default: module.OverviewPage })))

interface Entry {
  key: string
  label: string
  icon: LucideIcon
  page: ComponentType
}
const groups: { label?: string; entries: Entry[] }[] = [
  { entries: [{ key: "overview", label: "Overview", icon: HomeIcon, page: OverviewPage }] },
  {
    label: "Sources",
    entries: [
      { key: "servers", label: "MCP servers", icon: ServerIcon, page: ServersPage },
      { key: "tools", label: "Tools", icon: WrenchIcon, page: ToolsPage },
      { key: "connections", label: "Accounts", icon: KeyRoundIcon, page: ConnectionsPage },
      { key: "skills", label: "Skills", icon: SparklesIcon, page: SkillsPage },
    ],
  },
  {
    label: "Access",
    entries: [
      { key: "clients", label: "Agent clients", icon: BotIcon, page: ClientsPage },
      { key: "profiles", label: "Profiles", icon: UsersIcon, page: ProfilesPage },
      { key: "approvals", label: "Approvals", icon: StampIcon, page: ApprovalsPage },
    ],
  },
  {
    label: "Instance",
    entries: [
      { key: "audit", label: "Audit log", icon: ActivityIcon, page: AuditPage },
      { key: "backups", label: "Backups", icon: ArchiveIcon, page: BackupsPage },
      { key: "security", label: "Security", icon: ShieldIcon, page: SecurityPage },
      { key: "settings", label: "Settings", icon: SettingsIcon, page: SettingsPage },
    ],
  },
]
const entries = groups.flatMap((group) => group.entries)
// Bookmarks from the previous dashboard.
const renamed: Record<string, string> = { upstreams: "servers", management: "clients" }

function currentEntry() {
  const key = location.hash.slice(1)
  return entries.find((entry) => entry.key === (renamed[key] ?? key)) ?? entries[0]!
}

export function useEmergencyStop() {
  const { confirm } = useDialogs()
  const { setStopped } = useOwner()
  return (enabled: boolean, done?: () => void) =>
    confirm({
      title: enabled ? "Stop all tool calls?" : "Resume tool calls?",
      description: enabled
        ? "Every agent loses access to provider tools at once, and pending approvals are removed. You can still use this dashboard."
        : "Agents can call tools again under their current access.",
      action: enabled ? "Stop gateway" : "Resume gateway",
      destructive: enabled,
      run: async () => {
        await v1("emergency-stop", "POST", { enabled })
        setStopped(enabled)
        done?.()
      },
    })
}

export function Shell() {
  const [entry, setEntry] = useState(currentEntry)
  const { stopped, setStopped } = useOwner()
  const main = useRef<HTMLElement>(null)
  useEffect(() => {
    const change = () => {
      setEntry(currentEntry())
      main.current?.focus({ preventScroll: true })
      scrollTo(0, 0)
    }
    addEventListener("hashchange", change)
    return () => removeEventListener("hashchange", change)
  }, [])
  useEffect(() => {
    document.title = `${entry.label} · WhereMyMCP`
  }, [entry])
  useEffect(() => {
    void attempt(async () => setStopped((await v1("overview")).emergency_stop))
  }, [setStopped])
  const stop = useEmergencyStop()
  const Page = entry.page

  return (
    <SidebarProvider>
      <a href="#main" onClick={(event) => { event.preventDefault(); main.current?.focus() }} className="sr-only z-50 rounded-md bg-background px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2">
        Skip to content
      </a>
      <Navigation active={entry.key} />
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-10 flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b bg-background px-4 py-1.5 lg:px-6">
          <SidebarTrigger className="-ml-1.5" />
          <Separator orientation="vertical" className="mr-1 data-vertical:h-4 data-vertical:self-center" />
          <span className="min-w-0 truncate text-sm font-medium">{entry.label}</span>
          <div className="ml-auto shrink-0">
            {stopped ? (
              <Button size="sm" onClick={() => stop(false)}>
                <PlayIcon />
                Resume gateway
              </Button>
            ) : (
              <Button size="sm" variant="outline" onClick={() => stop(true)}>
                <CircleStopIcon />
                Stop gateway
              </Button>
            )}
          </div>
        </header>
        <main id="main" ref={main} tabIndex={-1} className="mx-auto w-full max-w-6xl flex-1 space-y-6 p-4 outline-none lg:p-6">
          <Suspense fallback={<Skeleton className="h-64 w-full" />}>
            <Page key={entry.key} />
          </Suspense>
        </main>
      </SidebarInset>
    </SidebarProvider>
  )
}

function Navigation({ active }: { active: string }) {
  const { setOpenMobile } = useSidebar()
  const { signOut } = useOwner()
  const { theme, toggleTheme } = useTheme()
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild>
              <a href="#overview" onClick={() => setOpenMobile(false)}>
                <CableIcon />
                <span className="font-semibold">WhereMyMCP</span>
              </a>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent asChild>
        <nav aria-label="Main">
          {groups.map((group, index) => (
            <SidebarGroup key={index}>
              {group.label && <SidebarGroupLabel>{group.label}</SidebarGroupLabel>}
              <SidebarGroupContent>
                <SidebarMenu>
                  {group.entries.map(({ key, label, icon: Icon }) => (
                    <SidebarMenuItem key={key}>
                      <SidebarMenuButton asChild isActive={key === active} tooltip={label}>
                        <a href={`#${key}`} aria-current={key === active ? "page" : undefined} onClick={() => setOpenMobile(false)}>
                          <Icon />
                          <span>{label}</span>
                        </a>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={toggleTheme} tooltip="Change theme">
              {theme === "dark" ? <SunIcon /> : <MoonIcon />}
              <span>{theme === "dark" ? "Light theme" : "Dark theme"}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              tooltip="Log out"
              onClick={() =>
                attempt(async () => {
                  await api("/auth/logout", "POST")
                  signOut()
                })
              }
            >
              <LogOutIcon />
              <span>Log out</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  )
}
