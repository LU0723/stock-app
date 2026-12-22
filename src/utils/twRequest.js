// MIS can take more than five seconds during the opening session. Leave time
// for its response, the serverless cold start and the client/server round trip.
export const TWSE_REQUEST_TIMEOUT_MS = 15_000
export const TW_CLIENT_TIMEOUT_MS = 22_000
