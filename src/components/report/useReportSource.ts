import { useEffect, useRef } from "react";
import {
  registerReportSourceProvider,
  type ReportSourceProvider,
} from "@/lib/report/optionsStore";

/**
 * Register a lazy report source getter for the current comparison session.
 * Uses a ref internally so re-renders never churn registrations.
 */
export function useReportSource(
  sessionId: string | undefined,
  getSource: ReportSourceProvider
): void {
  const ref = useRef(getSource);
  ref.current = getSource;

  useEffect(() => {
    if (!sessionId) return;
    return registerReportSourceProvider(sessionId, () => ref.current());
  }, [sessionId]);
}
