//! What went wrong, as a name and the values around it. The sentences are in src/text.ts, in every
//! language the window speaks, and a test there compares its names with the ones here.

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Code {
    // The app itself.
    NoAnswer,
    System,
    Storage,
    ProjectsUnreadable,
    ProjectsDamaged,
    ProjectsMissing,
    ProjectsChanged,
    ProjectsNewer,
    NotificationsNewer,
    // Projects and worktrees.
    WorktreeChanged,
    WorktreeMissing,
    WorktreeExists,
    WorktreeNotCreated,
    WorktreeNotFound,
    WorktreeBaseChanged,
    WorktreeNoCommit,
    WorktreePartlyCreated,
    // Why a worktree is not removed, and what a removal left.
    WorktreeMain,
    WorktreeLocked,
    WorktreeBusy,
    WorktreeSubmodules,
    WorktreeNested,
    WorktreeEdited,
    WorktreeUntracked,
    WorktreeHidden,
    WorktreeUnpushed,
    WorktreeLoose,
    WorktreeSession,
    WorktreeUnsaved,
    WorktreeDrafts,
    WorktreeUnchecked,
    WorktreeRemoving,
    WorktreeRemovalChanged,
    WorktreeMoveFailed,
    WorktreeFilesKept,
    WorktreeRemovalRecovery,
    BranchExists,
    RepositoryMoved,
    RepositoryMissing,
    RepositoryReplaced,
    RepositoryUnreadable,
    RepositoryStillThere,
    SeparatePrimaryUnknown,
    ProjectGone,
    ProjectUnregistered,
    FolderMissing,
    FolderReplaced,
    FolderUnreadable,
    FolderTooBroad,
    FolderOverlaps,
    FolderGitOptional,
    NotTopFolder,
    OutsideGone,
    NotInList,
    NotAbsolute,
    PathUnsupported,
    BadBranchName,
    BadWorkspaceName,
    // Git.
    GitNotRun,
    GitTimeout,
    GitUnreadable,
    GitFailed,
    GitListTooLarge,
    CommitBusy,
    CommitLocked,
    CommitOperation,
    CommitConflict,
    CommitDetached,
    CommitSigning,
    CommitHook,
    CommitSetupChanged,
    CommitStageRollback,
    CommitHookFailed,
    CommitGitFailed,
    CommitCanceled,
    CommitRunTimeout,
    CommitIdentity,
    CommitIndex,
    CommitSelection,
    CommitProtected,
    CommitSpecial,
    CommitHiddenIndex,
    CommitFilter,
    CommitPartlyStaged,
    CommitUnreadable,
    CommitChanged,
    CommitHeadChanged,
    CommitMessage,
    CommitUnknown,
    PushBusy,
    PushChanged,
    PushRemoteChanged,
    PushNewBranchListChanged,
    PushUnavailable,
    PushGitVersion,
    PushAuthentication,
    PushCheckFailed,
    PushRejected,
    PushUnknown,
    PushCanceled,
    PushStorage,
    PullChanged,
    PullUnknown,
    PullCheckout,
    PullResident,
    PullEditorUnknown,
    PullUnsupported,
    PullSetting,
    PullHook,
    PullFilter,
    PullSubmodule,
    PullHidden,
    PullStaged,
    PullEdited,
    PullUntracked,
    PullBuffer,
    PullDraft,
    // Sessions.
    TerminalsUnreadable,
    SessionsRunning,
    SessionOutOfReach,
    SessionElsewhere,
    SessionGone,
    SessionLimit,
    Quitting,
    CodexMissing,
    ClaudeMissing,
    AgentSettings,
    AgentSelection,
    AgentBusy,
    ConversationChecking,
    ConversationUnsure,
    ConversationNotSaved,
    ConversationNewer,
    ConversationStartUnsafe,
    ConversationInUse,
    ClaudeConversationInUse,
    TaskTooLarge,
    TaskInvalid,
    TaskShellEscape,
    TaskSlashCommand,
    TaskStorage,
    TaskUnavailable,
    TaskUncertain,
    InputTooLarge,
    OutputPosition,
    OutputUnreadable,
    Terminal,
    // Files.
    UnsavedFile,
    FileBlocked,
    FileChanged,
    FileMissing,
    FileReadOnly,
    FileTooLarge,
    NotText,
    MixedLineEndings,
    FileExchangeUnsupported,
    #[cfg(any(target_os = "linux", windows))]
    FileIdentityUnsupported,
    #[cfg(any(target_os = "linux", windows))]
    FileMetadataUnsupported,
    Disk,
    RecoveryUnavailable,
    RecoveryTooLarge,
    RecoveryProtectionFull,
    RecoveryInterruptedUnkept,
    RecoveryDraftExists,
    DraftUnavailable,
    DraftNewer,
    DraftChanged,
    DraftLimit,
    DiskFull,
    SaveOverlapped,
    SaveRecoveryUnverified,
    SaveUnknown,
    // The first screen.
    ToolTimeout,
    ToolFailed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Fault {
    pub code: Code,
    /// A number or path that belongs in the sentence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// What Git or the system said, word for word. It is not translated.
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    /// Why the thing named by `code` could not be done, when that has a name too.
    #[serde(skip_serializing_if = "Option::is_none")]
    cause: Option<Box<Fault>>,
}

impl Fault {
    pub fn detail(&self) -> Option<&str> {
        self.detail.as_deref()
    }

    pub fn with(code: Code, value: impl std::fmt::Display) -> Self {
        let mut fault = Self::from(code);
        fault.value = Some(value.to_string());
        fault
    }

    pub fn said(code: Code, detail: impl std::fmt::Display) -> Self {
        Self::from(code).with_detail(detail)
    }

    pub fn with_detail(mut self, detail: impl std::fmt::Display) -> Self {
        self.detail = Some(detail.to_string());
        self
    }

    pub fn because(code: Code, cause: Fault) -> Self {
        let mut fault = Self::from(code);
        fault.cause = Some(Box::new(cause));
        fault
    }

    pub fn with_cause(mut self, cause: Fault) -> Self {
        self.cause = Some(Box::new(cause));
        self
    }
}

impl From<Code> for Fault {
    fn from(code: Code) -> Self {
        Self {
            code,
            value: None,
            detail: None,
            cause: None,
        }
    }
}

impl From<std::io::Error> for Fault {
    fn from(error: std::io::Error) -> Self {
        use std::io::ErrorKind;
        if crate::held_folder::is_blocked(&error) {
            return Code::FileBlocked.into();
        }
        match error.kind() {
            ErrorKind::NotFound => Code::FileMissing.into(),
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => Code::DiskFull.into(),
            _ => Self::said(Code::Disk, error),
        }
    }
}

#[cfg(unix)]
impl From<rustix::io::Errno> for Fault {
    fn from(error: rustix::io::Errno) -> Self {
        std::io::Error::from(error).into()
    }
}
