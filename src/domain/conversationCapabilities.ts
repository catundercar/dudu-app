import type { PmRecord, QuickSessionRecord } from '../bridge/types';

export type ConversationMode = 'pm' | 'quick' | 'thread' | 'side-chat' | 'helper';

export interface ConversationWorkbenchCapabilities {
  enabled: boolean;
  threadsIndex: boolean;
  diff: boolean;
  libraryMemory: boolean;
  files: boolean;
  terminalPty: boolean;
  browserMirror: boolean;
  sideChat: boolean;
}

export interface ConversationCapabilities {
  // ---- PM-exclusive capabilities (enabled only when mode === 'pm') ----
  pmLedgerCards: boolean;
  pmSeatLifecycle: boolean;
  pmBlockedBanner: boolean;
  bellQueue: boolean;
  autoOpenProjectDocs: boolean;
  slashCommands: boolean;
  workspaceFoldersPopover: boolean;

  // ---- Thread / Task capabilities ----
  threadMetaHeader: boolean;
  agentSwitcher: boolean;
  threadSubViews: boolean;
  bareThreadLinks: boolean;
  mentions: boolean;

  // ---- Quick / SideChat capabilities ----
  quickSessionTabs: boolean;
  quickProjectLink: boolean;
  quickPromote: boolean;
  quickArchiveDelete: boolean;

  // ---- Unified core capabilities ----
  composer: boolean;
  stopTurn: boolean;
  thinkingAndTools: boolean;
  attachments: boolean;
  quoteAndRemark: boolean;
  messageContextMenu: boolean;
  search: boolean;
  pagination: boolean;
  workbench: ConversationWorkbenchCapabilities;
}

export interface ResolveCapabilitiesOptions {
  hasLinkedProject?: boolean;
  archived?: boolean;
  readOnly?: boolean;
}

export type WorkbenchHostScope =
  | {
      kind: 'project';
      key: string;
      slug: string;
      pm: PmRecord;
    }
  | {
      kind: 'quick';
      key: string;
      quickId: string;
      session: QuickSessionRecord;
      linkedPm: PmRecord | null;
    };

export function resolveConversationCapabilities(
  mode: ConversationMode,
  opts: ResolveCapabilitiesOptions = {},
): ConversationCapabilities {
  const hasLinkedProject = Boolean(opts.hasLinkedProject);
  const archived = Boolean(opts.archived);
  const readOnly = Boolean(opts.readOnly) || mode === 'helper';
  const canInteract = !archived && !readOnly;

  if (mode === 'pm') {
    return {
      pmLedgerCards: true,
      pmSeatLifecycle: true,
      pmBlockedBanner: true,
      bellQueue: true,
      autoOpenProjectDocs: true,
      slashCommands: true,
      workspaceFoldersPopover: true,
      threadMetaHeader: false,
      agentSwitcher: false,
      threadSubViews: false,
      bareThreadLinks: true,
      mentions: true,
      quickSessionTabs: false,
      quickProjectLink: false,
      quickPromote: false,
      quickArchiveDelete: false,
      composer: canInteract,
      stopTurn: canInteract,
      thinkingAndTools: false,
      attachments: canInteract,
      quoteAndRemark: canInteract,
      messageContextMenu: true,
      search: true,
      pagination: true,
      workbench: {
        enabled: true,
        threadsIndex: true,
        diff: true,
        libraryMemory: true,
        files: true,
        terminalPty: true,
        browserMirror: true,
        sideChat: true,
      },
    };
  }

  if (mode === 'quick') {
    return {
      pmLedgerCards: false,
      pmSeatLifecycle: false,
      pmBlockedBanner: false,
      bellQueue: false,
      autoOpenProjectDocs: false,
      slashCommands: false,
      workspaceFoldersPopover: false,
      threadMetaHeader: false,
      agentSwitcher: false,
      threadSubViews: false,
      bareThreadLinks: hasLinkedProject,
      mentions: hasLinkedProject,
      quickSessionTabs: true,
      quickProjectLink: true,
      quickPromote: true,
      quickArchiveDelete: true,
      composer: canInteract,
      stopTurn: canInteract,
      thinkingAndTools: true,
      attachments: canInteract,
      quoteAndRemark: canInteract,
      messageContextMenu: true,
      search: true,
      pagination: true,
      workbench: {
        enabled: true,
        threadsIndex: false,
        diff: false,
        libraryMemory: false,
        files: true,
        terminalPty: true,
        browserMirror: true,
        sideChat: false,
      },
    };
  }

  if (mode === 'side-chat') {
    return {
      pmLedgerCards: false,
      pmSeatLifecycle: false,
      pmBlockedBanner: false,
      bellQueue: false,
      autoOpenProjectDocs: false,
      slashCommands: false,
      workspaceFoldersPopover: false,
      threadMetaHeader: false,
      agentSwitcher: false,
      threadSubViews: false,
      bareThreadLinks: hasLinkedProject,
      mentions: hasLinkedProject,
      quickSessionTabs: false,
      quickProjectLink: false,
      quickPromote: false,
      quickArchiveDelete: false,
      composer: canInteract,
      stopTurn: canInteract,
      thinkingAndTools: true,
      attachments: canInteract,
      quoteAndRemark: false,
      messageContextMenu: true,
      search: false,
      pagination: true,
      workbench: {
        enabled: false,
        threadsIndex: false,
        diff: false,
        libraryMemory: false,
        files: false,
        terminalPty: false,
        browserMirror: false,
        sideChat: false,
      },
    };
  }

  if (mode === 'thread') {
    return {
      pmLedgerCards: false,
      pmSeatLifecycle: false,
      pmBlockedBanner: false,
      bellQueue: false,
      autoOpenProjectDocs: false,
      slashCommands: false,
      workspaceFoldersPopover: false,
      threadMetaHeader: true,
      agentSwitcher: true,
      threadSubViews: true,
      bareThreadLinks: true,
      mentions: true,
      quickSessionTabs: false,
      quickProjectLink: false,
      quickPromote: false,
      quickArchiveDelete: false,
      composer: canInteract,
      stopTurn: canInteract,
      thinkingAndTools: true,
      attachments: canInteract,
      quoteAndRemark: canInteract,
      messageContextMenu: true,
      search: false,
      pagination: true,
      workbench: {
        enabled: false,
        threadsIndex: false,
        diff: false,
        libraryMemory: false,
        files: false,
        terminalPty: false,
        browserMirror: false,
        sideChat: false,
      },
    };
  }

  // mode === 'helper' (strictly read-only)
  return {
    pmLedgerCards: false,
    pmSeatLifecycle: false,
    pmBlockedBanner: false,
    bellQueue: false,
    autoOpenProjectDocs: false,
    slashCommands: false,
    workspaceFoldersPopover: false,
    threadMetaHeader: true,
    agentSwitcher: false,
    threadSubViews: false,
    bareThreadLinks: false,
    mentions: false,
    quickSessionTabs: false,
    quickProjectLink: false,
    quickPromote: false,
    quickArchiveDelete: false,
    composer: false,
    stopTurn: false,
    thinkingAndTools: true,
    attachments: false,
    quoteAndRemark: false,
    messageContextMenu: true,
    search: false,
    pagination: true,
    workbench: {
      enabled: false,
      threadsIndex: false,
      diff: false,
      libraryMemory: false,
      files: false,
      terminalPty: false,
      browserMirror: false,
      sideChat: false,
    },
  };
}
