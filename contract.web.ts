// Bottle-Voice web contract: exports the Voice Remote side-pane token.
import { plugin } from "@earendil-works/pi-roam/v1/web";

const voiceWeb = plugin("bottle.voice");

/** Responsive Radio / Chat pocket voice remote side pane in a session's "+" menu. */
export const VoiceRemotePane = voiceWeb.sidePart("remote");
