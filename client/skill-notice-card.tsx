import type { ReactNode } from "react";
import { Text, View } from "react-native";
import type { useStyles } from "./skill-hub-screen";

export type NoticeTone = "good" | "warn" | "bad" | "info";

/** One notice about a copy: what happened in the tone's color, the skill, what it means, and the answers. */
export function NoticeCard({
  tone,
  heading,
  name,
  styles,
  testID,
  children,
}: {
  tone: NoticeTone;
  heading: string;
  name: string;
  styles: ReturnType<typeof useStyles>;
  testID?: string;
  children?: ReactNode;
}) {
  const color = { good: styles.kickerGood, warn: styles.kickerWarn, bad: styles.kickerBad, info: styles.kickerInfo }[tone];
  return (
    <View testID={testID} style={styles.panel}>
      <View style={{ gap: 2 }}>
        <Text style={[styles.kicker, color]}>{heading}</Text>
        <Text style={styles.cardName}>{name}</Text>
      </View>
      {children}
    </View>
  );
}
