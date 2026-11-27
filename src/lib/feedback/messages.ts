import { registerDefaultFeedbackMessages } from "./i18n";

/**
 * Default English fallback catalog for Activity Center, notifications,
 * error taxonomy, and recovery flows (#35).
 */
export const DEFAULT_FEEDBACK_MESSAGES: Readonly<Record<string, string>> = {
  // Generic pass-through (structured dynamic text)
  "feedback.raw": "{text}",

  // Categories
  "feedback.category.comparison": "Comparison",
  "feedback.category.scan": "Scan",
  "feedback.category.copy": "Copy",
  "feedback.category.delete": "Delete",
  "feedback.category.sync": "Sync",
  "feedback.category.merge": "Merge",
  "feedback.category.save": "Save",
  "feedback.category.session": "Session",
  "feedback.category.settings": "Settings",
  "feedback.category.update": "Update",
  "feedback.category.system": "System",

  // Severities
  "feedback.severity.info": "Info",
  "feedback.severity.success": "Success",
  "feedback.severity.warning": "Warning",
  "feedback.severity.error": "Error",
  "feedback.severity.critical": "Critical",

  // Panel & UI
  "feedback.panel.title": "Activity",
  "feedback.panel.ariaLabel": "Activity Center",
  "feedback.panel.empty":
    "No activity yet. Comparisons, copies, saves, and errors will appear here.",
  "feedback.panel.emptyFiltered": "No activity matches the current filters.",
  "feedback.panel.searchPlaceholder": "Filter activity…",
  "feedback.panel.markAllRead": "Mark all read",
  "feedback.panel.clear": "Clear",
  "feedback.panel.export": "Export activity",
  "feedback.panel.copyDiagnostics": "Copy diagnostics",
  "feedback.panel.diagnosticsCopied": "Diagnostics copied to clipboard",
  "feedback.panel.detailsCopied": "Details copied to clipboard",
  "feedback.panel.includeFullPaths": "Include full paths",
  "feedback.panel.activeJobs": "Active jobs",
  "feedback.panel.history": "History",
  "feedback.panel.detailsHeading": "Event details",
  "feedback.panel.technicalDetail": "Technical details",
  "feedback.panel.failedItems": "Failed items ({count})",
  "feedback.panel.moreToasts": "+{count} more",
  "feedback.panel.dismissedUndo": "Event dismissed.",
  "feedback.panel.today": "Today",
  "feedback.panel.yesterday": "Yesterday",
  "feedback.panel.earlier": "Earlier",
  "feedback.panel.allSeverities": "All levels",
  "feedback.panel.allCategories": "All categories",
  "feedback.panel.unreadCount": "{count} unread",

  // Actions
  "feedback.action.retry": "Retry",
  "feedback.action.rePick": "Re-pick",
  "feedback.action.reload": "Reload",
  "feedback.action.openSettings": "Open Settings",
  "feedback.action.resetView": "Reset view",
  "feedback.action.contactSupport": "Copy diagnostics",
  "feedback.action.showDetails": "Show details",
  "feedback.action.copyDetails": "Copy details",
  "feedback.action.copyDiagnostics": "Copy diagnostics",
  "feedback.action.dismiss": "Dismiss",
  "feedback.action.undo": "Undo",
  "feedback.action.cancel": "Cancel",
  "feedback.action.openLocation": "Open location",
  "feedback.action.openSession": "Open session",
  "feedback.action.restoreBackup": "Restore backup",
  "feedback.action.exportBrokenState": "Export broken state",
  "feedback.action.viewReleaseNotes": "View release notes",
  "feedback.action.goHome": "Go Home",
  "feedback.action.resetSession": "Reset session state",
  "feedback.action.openActivity": "Open Activity",

  // Error taxonomy summaries
  "feedback.error.validation.title": "Invalid input",
  "feedback.error.validation.message": "{detail}",
  "feedback.error.notFound.title": "Item not found",
  "feedback.error.notFound.message":
    "The file or folder could not be found. It may have moved or been deleted.",
  "feedback.error.permission.title": "Permission required",
  "feedback.error.permission.message":
    "Write or read access was denied. Re-pick with write permission, check Settings, or choose a different provider.",
  "feedback.error.readOnly.title": "Read-only session or destination",
  "feedback.error.readOnly.message":
    "Unlock the session or choose a writable destination to make changes.",
  "feedback.error.conflict.title": "Destination conflict",
  "feedback.error.conflict.message":
    "An item already exists at the destination or was modified externally.",
  "feedback.error.unsupported.title": "Unsupported format or operation",
  "feedback.error.unsupported.message":
    "Detected format ({format}) is not supported for this action. Try Hex or Text fallback.",
  "feedback.error.unsupported.messageNoFormat":
    "This file format or operation is not supported in the current view.",
  "feedback.error.network.title": "Network error",
  "feedback.error.network.message":
    "The network request failed. Check your connection and retry.",
  "feedback.error.io.title": "File I/O error",
  "feedback.error.io.message":
    "Could not read or write the file. Re-pick or reload to try again.",
  "feedback.error.parse.title": "Could not parse input",
  "feedback.error.parse.message":
    "The file or payload could not be parsed cleanly.",
  "feedback.error.quota.title": "Browser storage quota exceeded",
  "feedback.error.quota.message":
    "Local storage is full. Large view state was omitted; export or clear old data in Settings.",
  "feedback.error.cancelled.title": "Operation cancelled",
  "feedback.error.cancelled.message": "The operation was cancelled before completion.",
  "feedback.error.timeout.title": "Operation timed out",
  "feedback.error.timeout.message":
    "The operation took too long and was stopped to keep the app responsive.",
  "feedback.error.workerCrashed.title": "Comparison worker restarted",
  "feedback.error.workerCrashed.message":
    "The background comparison worker stopped unexpectedly. Retry the comparison.",
  "feedback.error.internal.title": "Unexpected application error",
  "feedback.error.internal.message":
    "Diverge hit an unexpected internal error. Your files on disk were not changed.",
  "feedback.error.unknown.title": "Operation could not complete",
  "feedback.error.unknown.message":
    "An unexpected error occurred during {operation}.",

  // Integration & lifecycle messages
  "feedback.job.running": "{kind} in progress",
  "feedback.job.progress": "{phase} ({pct}%)",
  "feedback.job.completed": "{kind} completed",
  "feedback.job.cancelled": "{kind} cancelled",
  "feedback.job.workerFallback": "Running comparisons in fallback mode",
  "feedback.command.failed": "Command failed: {commandId}",
  "feedback.command.disabled": "Command unavailable: {commandId}",
  "feedback.layout.warning": "Layout recovered from warning",
  "feedback.settings.warning": "Settings recovered with defaults",
  "feedback.settings.quota": "Settings storage quota exceeded",
  "feedback.session.corrupt": "Session storage recovered in safe mode",
  "feedback.session.quota": "Session storage quota exceeded",
  "feedback.session.handleLost": "Could not restore {count} previous file handle(s)",
  "feedback.launch.error.title": "Could not open the request",
  "feedback.launch.error.message": "{detail}",
  "feedback.session.handleLostMessage":
    "Re-pick {names} to resume without reloading other tabs.",
  "feedback.activity.corrupt": "Activity history reset in safe mode",
  "feedback.activity.corruptMessage":
    "Corrupt persisted activity data was backed up and the app booted with defaults.",
  "feedback.sync.partialFailure": "Sync finished with {count} failed item(s)",
  "feedback.sync.complete": "Sync complete: {summary}",
  "feedback.unhandled.error": "Unhandled application error",
  "feedback.unhandled.rejection": "Unhandled background rejection",
  "feedback.render.crash": "View crashed unexpectedly",
  "feedback.update.available": "Update available: v{version}",
  "feedback.update.availableMessage":
    "A newer version of Diverge is available. Review release notes or adjust update preferences in Settings.",
  "feedback.draft.recovered": "Recovered unsaved draft",
  "feedback.draft.recoveredMessage":
    "An autosaved draft is available for review. Original files are untouched.",
};

registerDefaultFeedbackMessages(DEFAULT_FEEDBACK_MESSAGES);
