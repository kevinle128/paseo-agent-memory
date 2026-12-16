import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { ChangeViewer, useLoadedChanges } from "./change-viewer";
import { messages } from "./messages";
import { changeErrorKey } from "./send-change-dialog";
import type { useStyles } from "./skill-hub-screen";
import { reviewBase } from "./skill-hub-view";
import { TEAM_REQUEST_REASON_MAX, type HubRequest, type TeamRequestErrorCode } from "../shared/skill-hub";

export interface ReviewRequestDialogProps {
  request: HubRequest | null;
  /** The version the team has now, or null when the catalog does not list the plugin. */
  catalogVersion: number | null;
  busy: boolean;
  /** Why the last answer failed. */
  failure: TeamRequestErrorCode | null;
  styles: ReturnType<typeof useStyles>;
  /** Answers the request; true when it was accepted. */
  onDecide: (action: "approve" | "reject", reason?: string) => Promise<boolean>;
  onClose: () => void;
}

/** An admin reads the files of a pending change request, then approves or rejects it. */
export function ReviewRequestDialog({ request, catalogVersion, busy, failure, styles, onDecide, onClose }: ReviewRequestDialogProps) {
  const { t, locale } = useTranslation(messages);
  const loaded = useLoadedChanges(request ? { source: "request", requestId: request.requestId } : null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const requestId = request?.requestId ?? "";
  useEffect(() => {
    setRejecting(false);
    setReason("");
  }, [requestId]);

  const decide = async (action: "approve" | "reject") => {
    if (await onDecide(action, action === "reject" ? reason : undefined)) onClose();
  };
  const base = request ? reviewBase(request, catalogVersion) : null;
  const time = request ? new Date(request.submittedAtMs).toLocaleString(locale) : "";
  return (
    <Modal
      open={request !== null}
      title={request ? t("review.title", { plugin: request.name, by: request.submittedBy || t("hub.dash") }) : ""}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content>
        {request && base ? (
          <View testID="review-request" style={{ gap: 12 }}>
            <Text style={styles.lead}>
              {base.baseVersion === null
                ? t("review.sentAt", { time })
                : t(base.current ? "review.basedOnCurrent" : "review.basedOn", { version: base.baseVersion, time })}
            </Text>
            {request.note ? <Text style={styles.text}>{t("review.note", { note: request.note })}</Text> : null}
            {loaded.state === "loading" ? <Text style={styles.muted}>{t("changes.loading")}</Text> : null}
            {loaded.state === "error" ? <Text style={styles.error}>{t(changeErrorKey(loaded.code))}</Text> : null}
            {loaded.state === "ok" ? <ChangeViewer changes={loaded.changes} styles={styles} /> : null}
            {failure ? <Text style={styles.error}>{t(`requestErrors.${failure}`)}</Text> : null}
            {rejecting ? (
              <View style={{ gap: 8 }}>
                <TextInput
                  testID="review-reason"
                  value={reason}
                  onChangeText={(value) => setReason(value.slice(0, TEAM_REQUEST_REASON_MAX))}
                  placeholder={t("hub.requests.reasonPlaceholder")}
                  style={styles.input}
                />
                <Text style={styles.muted}>{t("hub.requests.reasonCount", { count: reason.length, max: TEAM_REQUEST_REASON_MAX })}</Text>
              </View>
            ) : null}
            <View style={[styles.row, { justifyContent: "flex-end" }]}>
              {rejecting ? (
                <>
                  <Pressable testID="review-reject-cancel" accessibilityRole="button" accessibilityLabel={t("hub.requests.cancel")} disabled={busy} onPress={() => setRejecting(false)} style={styles.ghost}>
                    <Text style={styles.text}>{t("hub.requests.cancel")}</Text>
                  </Pressable>
                  <Pressable testID="review-reject-confirm" accessibilityRole="button" accessibilityLabel={t("hub.requests.rejectConfirm")} disabled={busy} onPress={() => void decide("reject")} style={styles.primary}>
                    <Text style={styles.primaryText}>{busy ? t("hub.requests.working") : t("hub.requests.rejectConfirm")}</Text>
                  </Pressable>
                </>
              ) : (
                <>
                  <Pressable testID="review-reject" accessibilityRole="button" accessibilityLabel={t("review.reject")} disabled={busy} onPress={() => setRejecting(true)} style={styles.ghost}>
                    <Text style={styles.text}>{t("review.reject")}</Text>
                  </Pressable>
                  <Pressable
                    testID="review-approve"
                    accessibilityRole="button"
                    accessibilityLabel={t("review.approve", { version: base.nextVersion })}
                    disabled={busy}
                    onPress={() => void decide("approve")}
                    style={styles.primary}
                  >
                    <Text style={styles.primaryText}>{busy ? t("hub.requests.working") : t("review.approve", { version: base.nextVersion })}</Text>
                  </Pressable>
                </>
              )}
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
