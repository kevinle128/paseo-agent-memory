import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import type { TeamSkill } from "../shared/skill-copies";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { teamSkillRows, type TeamSkillRow } from "./skill-hub-view";

export interface TeamSkillsSectionProps {
  skills: readonly TeamSkill[];
  failed: boolean;
  styles: ReturnType<typeof useStyles>;
  onOpen: (row: TeamSkillRow) => void;
}

/** The personal skills of teammates, one row per name. */
export function TeamSkillsSection({ skills, failed, styles, onOpen }: TeamSkillsSectionProps) {
  const { t } = useTranslation(messages);
  const [query, setQuery] = useState("");
  const rows = teamSkillRows(skills, query);
  return (
    <View testID="team-skills" style={{ gap: 8 }}>
      <Text style={styles.sectionTitle}>{t("copies.teamSkills")}</Text>
      <TextInput value={query} onChangeText={setQuery} placeholder={t("copies.search")} style={styles.input} />
      {failed ? <Text style={styles.error}>{t("copies.loadFailed")}</Text> : null}
      {!failed && rows.length === 0 ? <Text style={styles.muted}>{t("copies.none")}</Text> : null}
      {rows.length > 0 ? (
        <View style={styles.list}>
          {rows.map((row) => (
            <Pressable
              key={row.name}
              testID={`team-skill:${row.name}`}
              accessibilityRole="button"
              accessibilityLabel={row.name}
              onPress={() => onOpen(row)}
              style={styles.listRow}
            >
              <View style={styles.listMain}>
                <Text style={styles.text}>{row.name}</Text>
                <Text style={styles.muted}>{t("copies.row", { versions: row.versions.length, people: row.people })}</Text>
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}
