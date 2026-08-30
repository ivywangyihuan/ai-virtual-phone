import type { Character } from "./character-types";

/** Stable product contact id. It is intentionally not a Character-storage id. */
export const LEO_CONTACT_ID = "leo-gateway";
/** Contact-record id used by the first Leo contact-list integration. */
const LEGACY_LEO_CONTACT_ID = "contact_leo_gateway";

export function isLeoContactId(contactId: string | null | undefined): boolean {
    return contactId === LEO_CONTACT_ID || contactId === LEGACY_LEO_CONTACT_ID;
}

/** Display metadata only. Identity and conversation content remain Gateway-owned. */
export function getLeoCharacter(): Character {
    return {
        id: LEO_CONTACT_ID,
        name: "Leo",
        avatar: null,
        persona: "",
        createdAt: "1970-01-01T00:00:00.000Z",
        updatedAt: "1970-01-01T00:00:00.000Z",
    };
}
