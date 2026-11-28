/**
 * Must be the first import in `main.tsx`: stores read localStorage when their
 * modules load, so legacy keys have to be copied to the current ones before that.
 */
import { importLegacyAppStorage } from "@/lib/sessions/legacyStorage";
import { getRawStorage } from "@/lib/sessions/persistence";

importLegacyAppStorage(getRawStorage());
