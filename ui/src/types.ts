import type { PermissionCheck } from '../../src/feishu-permissions';
import type { CompatibilityReport } from '../../src/compatibility';

export type Config = {
  appId: string; hasSecret: boolean; enabled: boolean; allowedActors: string[];
  groupWorkspace?: string;
  actors?: Record<string, Profile>;
  defaultWorkspace: string; model: string; effort: string; progress: boolean; autoNotifyDesktop: boolean;
  desktopNotificationMode: 'all' | 'long'; desktopNotificationMinMinutes: number;
  notifyDesktopRequests?: boolean; notifyConnectionIssues?: boolean;
  desktopNotificationTarget?: DesktopNotificationTarget | null;
  adminId?: string; allowedGroups?: string[]; groups?: Record<string, {name?:string; avatar?:string; alias?:string; mode:'off'|'all'}>;
  departedGroupNames?: Record<string, string>;
  commonInstructions?: string; roleInstructions?: string; privateRoleInstructions?: string;
  instructionDefaults?: Record<'commonInstructions' | 'privateRoleInstructions' | 'roleInstructions', string>;
};
export type DesktopNotificationTarget = { chatId: string; actorId: string; botAppId: string };
export type Profile = { name?: string; alias?: string; sender?: string; avatar?: string };
export type Task = { id:string; actorId:string; chatId:string; at:string; updatedAt:string; status:string; sender?:string; summary?:string; group:boolean };
export type TaskDetail = { id:string; cwd:string; threadId?:string; turnId?:string; title?:string; request?:string; result?:string; error?:string };
export type AppState = {
  csrfToken: string;
  activeWork?: boolean;
  service: { name: string; version: string; uptimeSeconds: number; startedAt: string };
  config: Config;
  connection: { status: 'stopped' | 'connecting' | 'connected' | 'error'; detail?: string;  };
  permissionCheck?: PermissionCheck;
  compatibility?: CompatibilityReport | null;
  codex: { available: boolean; authenticated?: boolean; version?: string; mode?: string; error?: string };
  runtime?: DesktopStatus;
  adminCandidates?: string[];
  notificationTargets?: DesktopNotificationTarget[];
  migration?: {id:string; name:string; appId:string}[];
  groupSessions?: Record<string, { threadId:string; createdAt?:string; cwd:string; busy:boolean }>;
  groupsSyncedAt?: string;
  operations?: Task[];
  pendingActors: { actorId: string; chatId: string; lastSeenAt: string; botId?: string; botName?: string }[];
  pendingGroups?: { botId: string; chatId: string; title?: string; actorId?: string; lastSeenAt?: string }[];
  logs: { id: string; at: string; level: 'info' | 'warn' | 'error'; text: string }[];
};
export type DesktopStatus = {
  codexUpdate?: { state: 'recovering' | 'expired'; message: string };
  shellVersion?: string;
  state?: string; canWrite?: boolean; reason?: string; actionError?: string; preferencesWarning?: string;
  phase?: string; message?: string; error?: string;
  runtime?: { state?: string; status?: string; detail?: string };
  bridge?: { state?: string; status?: string; detail?: string };
  desktop?: { mode?: string; running?: boolean };
  launch?: { state: 'idle' | 'opening' | 'confirming' | 'switching' | 'error'; message?: string };
  update?: { phase: 'unavailable' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'; version?: string; percent?: number; error?: string };
  [key: string]: unknown;
};
export type DesktopPreferences = { openCodexOnLaunch: boolean; openAtLogin: boolean; closeWindowAction: 'tray' | 'quit' };
export type DesktopAction = 'openCodex' | 'retry' | 'openLogs' | 'quit' | 'switchToShared' | 'checkForUpdates' | 'downloadUpdate' | 'installUpdate';
export type DesktopResult = { ok?: boolean; error?: string; message?: string; [key: string]: unknown } | void;
declare global {
  interface Window {
    feishuCodex?: {
      getStatus(): Promise<DesktopStatus>;
      openCodex(): Promise<DesktopResult>;
      retry(): Promise<DesktopResult>;
      openLogs(): Promise<DesktopResult>;
      quit(): Promise<DesktopResult>;
      checkForUpdates(): Promise<DesktopResult>;
      downloadUpdate(): Promise<DesktopResult>;
      installUpdate(): Promise<DesktopResult>;
      getPreferences(): Promise<DesktopPreferences>;
      setPreferences(preferences: DesktopPreferences): Promise<DesktopPreferences>;
      chooseWorkspace(): Promise<string | null>;
      switchToShared(): Promise<DesktopResult>;
      setupFresh(): Promise<DesktopResult>;
      restoreExisting(): Promise<DesktopResult>;
      migrate(): Promise<DesktopResult>;
      onStatus?(callback: (status: DesktopStatus) => void): () => void;
    };
  }
}
