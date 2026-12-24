// @ts-check
/** @param {unknown} error */
export const errorText = (error) => (error instanceof Error ? error.message : String(error));
