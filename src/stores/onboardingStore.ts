import { create } from "zustand";

const STORAGE_KEY = "twincraft.onboarding";

interface PersistedOnboarding {
  welcomeDismissed: boolean;
  dismissedTips: string[];
  lastSeenVersion: string | null;
}

function load(): PersistedOnboarding {
  const fallback: PersistedOnboarding = { welcomeDismissed: false, dismissedTips: [], lastSeenVersion: null };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<PersistedOnboarding>;
    return {
      welcomeDismissed: p.welcomeDismissed === true,
      dismissedTips: Array.isArray(p.dismissedTips)
        ? p.dismissedTips.filter((t): t is string => typeof t === "string").slice(0, 50)
        : [],
      lastSeenVersion: typeof p.lastSeenVersion === "string" ? p.lastSeenVersion : null,
    };
  } catch {
    return fallback;
  }
}

function save(s: PersistedOnboarding): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // Storage may be unavailable; onboarding then simply shows again next time.
  }
}

interface OnboardingState extends PersistedOnboarding {
  /** "Skip" hides the welcome panel until the next launch only. */
  welcomeSkipped: boolean;
  /** Set for this launch when the app was updated since the last run. */
  whatsNewPending: boolean;
  dismissWhatsNew: () => void;
  skipWelcome: () => void;
  dismissWelcomeForever: () => void;
  showWelcomeAgain: () => void;
  dismissTip: (id: string) => void;
  resetTips: () => void;
  /** Record the running version; returns true when this is an update (not a first run). */
  markVersionSeen: (version: string) => boolean;
}

function persisted(s: OnboardingState): PersistedOnboarding {
  return {
    welcomeDismissed: s.welcomeDismissed,
    dismissedTips: s.dismissedTips,
    lastSeenVersion: s.lastSeenVersion,
  };
}

export const useOnboardingStore = create<OnboardingState>()((set, get) => ({
  ...load(),
  welcomeSkipped: false,
  whatsNewPending: false,
  dismissWhatsNew: () => set({ whatsNewPending: false }),
  skipWelcome: () => set({ welcomeSkipped: true }),
  dismissWelcomeForever: () => {
    set({ welcomeDismissed: true, welcomeSkipped: true });
    save(persisted(get()));
  },
  showWelcomeAgain: () => {
    set({ welcomeDismissed: false, welcomeSkipped: false });
    save(persisted(get()));
  },
  dismissTip: (id) => {
    if (get().dismissedTips.includes(id)) return;
    set((s) => ({ dismissedTips: [...s.dismissedTips, id] }));
    save(persisted(get()));
  },
  resetTips: () => {
    set({ dismissedTips: [] });
    save(persisted(get()));
  },
  markVersionSeen: (version) => {
    const prev = get().lastSeenVersion;
    if (prev === version) return false;
    set({ lastSeenVersion: version, whatsNewPending: prev !== null });
    save(persisted(get()));
    return prev !== null;
  },
}));

/** True when a tip has not been dismissed. */
export function isTipActive(id: string): boolean {
  return !useOnboardingStore.getState().dismissedTips.includes(id);
}
