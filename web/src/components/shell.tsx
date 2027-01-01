import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react"
import {
  ActivityIcon,
  ArchiveIcon,
  BookOpenIcon,
  CircleHelpIcon,
  CircleStopIcon,
  HomeIcon,
  KeyRoundIcon,
  LogOutIcon,
  MoonIcon,
  PlayIcon,
  ServerIcon,
  SettingsIcon,
  ShieldIcon,
  SquareTerminalIcon,
  StampIcon,
  SunIcon,
  UsersIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react"
import { cn } from "cn"

import { Brand } from "@/components/brand"
import { attempt, useDialogs } from "@/components/dialogs"
import { useOwner } from "@/components/owner"
import { TourPanel, TourProvider, useTour } from "@/components/tour"
import { Button } from "@/components/ui/button"
import {
  Sidebar,
  SidebarContent,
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
import { GuidePage } from "@/pages/guide"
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
      { key: "skills", label: "Skills", icon: BookOpenIcon, page: SkillsPage },
    ],
  },
  {
    label: "Access",
    entries: [
      { key: "clients", label: "Agent clients", icon: SquareTerminalIcon, page: ClientsPage },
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
    ],
  },
]
const settings: Entry = { key: "settings", label: "Settings", icon: SettingsIcon, page: SettingsPage }
const guide: Entry = { key: "guide", label: "Guide", icon: CircleHelpIcon, page: GuidePage }
const entries = [...groups.flatMap((group) => group.entries), guide, settings]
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
        ? "Every agent loses access to provider tools at once, and pending approvals are removed. Changes through management stop too; reads still work. You can still use this dashboard."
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
  return (
    <TourProvider>
      <Pages />
    </TourProvider>
  )
}

function Pages() {
  const [entry, setEntry] = useState(currentEntry)
  const { setStopped } = useOwner()
  const { step } = useTour()
  const main = useRef<HTMLElement>(null)
  useEffect(() => {
    const change = () => {
      setEntry(currentEntry())
      if (!document.activeElement?.closest("[data-tour]")) main.current?.focus({ preventScroll: true })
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
  const Page = entry.page

  return (
    <SidebarProvider>
      <a href="#main" onClick={(event) => { event.preventDefault(); main.current?.focus() }} className="sr-only z-50 rounded-md bg-background px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2">
        Skip to content
      </a>
      <Navigation active={entry.key} />
      <SidebarInset className="min-w-0">
        <Header title={entry.label} />
        <main id="main" ref={main} tabIndex={-1} className={cn("mx-auto w-full max-w-7xl flex-1 space-y-6 p-4 outline-none lg:p-6", step !== null && "pb-64 lg:pb-64")}>
          <Suspense fallback={<Skeleton className="h-64 w-full" />}>
            <Page key={entry.key} />
          </Suspense>
        </main>
        <TourPanel />
      </SidebarInset>
    </SidebarProvider>
  )
}

function Header({ title }: { title: string }) {
  const { stopped } = useOwner()
  const { open, openMobile, isMobile } = useSidebar()
  const stop = useEmergencyStop()
  return (
    <header className="sticky top-0 z-10 flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b bg-background px-4 py-1.5 lg:px-6">
      <SidebarTrigger className="-ml-1.5" aria-expanded={isMobile ? openMobile : open} />
      <h1 className="min-w-0 truncate text-base font-medium">{title}</h1>
      <div className="ml-auto shrink-0">
        {stopped ? (
          <Button onClick={() => stop(false)}>
            <PlayIcon />
            Resume gateway
          </Button>
        ) : (
          <Button variant="outline" onClick={() => stop(true)}>
            <CircleStopIcon />
            Stop gateway
          </Button>
        )}
      </div>
    </header>
  )
}

function NavLink({ entry: { key, label, icon: Icon }, active }: { entry: Entry; active: string }) {
  const { setOpenMobile } = useSidebar()
  const current = key === active
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={current}
        tooltip={label}
        // The bar, the outline and the heavier text mark the current page, also when only icons show.
        className="relative data-active:bg-background data-active:ring-1 data-active:ring-sidebar-border data-active:before:absolute data-active:before:inset-y-1.5 data-active:before:left-0 data-active:before:w-1 data-active:before:rounded-r-sm data-active:before:bg-brand data-active:focus-visible:ring-2 data-active:focus-visible:ring-sidebar-ring"
      >
        <a href={`#${key}`} aria-current={current ? "page" : undefined} onClick={() => setOpenMobile(false)}>
          <Icon />
          <span>{label}</span>
        </a>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

function Navigation({ active }: { active: string }) {
  const { setOpenMobile } = useSidebar()
  const { signOut } = useOwner()
  const { theme, toggleTheme } = useTheme()
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="h-12 justify-center border-b">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild className="group-data-[collapsible=icon]:p-1.5!">
              <a href="#overview" onClick={() => setOpenMobile(false)}>
                <Brand />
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
                <SidebarMenu className="gap-1">
                  {group.entries.map((entry) => (
                    <NavLink key={entry.key} entry={entry} active={active} />
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
          <SidebarGroup className="mt-auto">
            <SidebarMenu className="gap-1">
              <NavLink entry={guide} active={active} />
              <NavLink entry={settings} active={active} />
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
          </SidebarGroup>
        </nav>
      </SidebarContent>
    </Sidebar>
  )
}
