import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { SpeechCustomWords } from "@t3tools/contracts";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { useGT, useLocale } from "gt-react-native";
import { use, useState } from "react";
import { ScrollView, TextInput, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { languageLabel } from "../../lib/languageLabel";
import { padcodeAuthAtom, type PadcodeAuthState } from "../../state/padcodeAuthState";
import {
  updateUserSettings,
  userSettingsLoadedAtom,
  userSpeechCustomWordsAtom,
  userSpeechLanguageAtom,
} from "../../state/userSettings";
import { SettingsSection } from "./components/SettingsSection";

const isDictionary = Schema.is(SpeechCustomWords);
const aliasSlots = Array.from({ length: 8 }, (_, position) => position);

export function SpeechPreferencesSection() {
  const auth = useAtomValue(padcodeAuthAtom);
  return auth.status === "signedIn" ? <SpeechPreferences key={auth.me.userId} auth={auth} /> : null;
}

function SpeechPreferences({ auth }: { auth: PadcodeAuthState }) {
  const gt = useGT();
  const locale = useLocale();
  const registry = use(RegistryContext);
  const loaded = useAtomValue(userSettingsLoadedAtom);
  const language = useAtomValue(userSpeechLanguageAtom);
  const words = useAtomValue(userSpeechCustomWordsAtom);
  const [sheet, setSheet] = useState<"language" | "dictionary" | null>(null);
  const [saving, setSaving] = useState(false);
  const languageTitle = gt`Transcription language`;
  const dictionaryTitle = gt`Personal dictionary`;
  const automatic = gt`Auto-detect`;
  const effective = effectiveSpeechLanguage(cloudSpeechLanguages, language);
  const save = async (
    patch: { speechLanguage: string } | { speechCustomWords: SpeechCustomWords },
  ) => {
    if (saving || registry.get(padcodeAuthAtom) !== auth || !registry.get(userSettingsLoadedAtom))
      return false;
    if ("speechCustomWords" in patch && registry.get(userSpeechCustomWordsAtom) !== words)
      return false;
    setSaving(true);
    const saved = await updateUserSettings(patch);
    if (registry.get(padcodeAuthAtom) !== auth) return false;
    setSaving(false);
    if (!saved) Dialog.alert(gt`Setting not saved`, gt`An error occurred.`);
    else if ("speechLanguage" in patch) setSheet(null);
    return saved;
  };
  return (
    <>
      <SettingsSection>
        <ListRow
          label={languageTitle}
          detail={
            !loaded
              ? gt`Loading…`
              : effective === "auto"
                ? automatic
                : languageLabel(effective, locale)
          }
          disabled={!loaded || saving}
          onPress={() => setSheet("language")}
        />
        <View className="border-t border-border-subtle">
          <ListRow
            label={dictionaryTitle}
            detail={loaded ? String(words.length) : gt`Loading…`}
            disabled={!loaded || saving}
            onPress={() => setSheet("dictionary")}
          />
        </View>
      </SettingsSection>
      {loaded && sheet && (
        <Sheet
          title={sheet === "language" ? languageTitle : dictionaryTitle}
          onClose={() => setSheet(null)}
          dismissDisabled={saving}
        >
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            automaticallyAdjustKeyboardInsets
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-4 px-5 pt-2 pb-8"
          >
            {sheet === "language" ? (
              <ListSection>
                {[
                  { code: "auto", label: automatic },
                  ...cloudSpeechLanguages.languages
                    .map((code) => ({ code, label: languageLabel(code, locale) }))
                    .sort((a, b) => a.label.localeCompare(b.label, locale)),
                ].map(({ code, label }, index) => (
                  <ListChoiceRow
                    key={code}
                    label={label}
                    selected={effective === code}
                    separated={index > 0}
                    disabled={saving}
                    onPress={() => {
                      if (code === language) setSheet(null);
                      else void save({ speechLanguage: code });
                    }}
                  />
                ))}
              </ListSection>
            ) : (
              <Dictionary
                words={words}
                saving={saving}
                onSave={(speechCustomWords) => save({ speechCustomWords })}
              />
            )}
          </ScrollView>
        </Sheet>
      )}
    </>
  );
}

type Word = SpeechCustomWords[number];

function Dictionary({
  words,
  saving,
  onSave,
}: {
  words: SpeechCustomWords;
  saving: boolean;
  onSave: (words: SpeechCustomWords) => Promise<boolean>;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState<Word | "new" | null>(null);
  if (editing !== null) {
    return (
      <WordEditor
        words={words}
        entry={editing === "new" ? undefined : editing}
        saving={saving}
        onSave={(next) =>
          void onSave(next).then((saved) => {
            if (saved) setEditing(null);
          })
        }
        onCancel={() => setEditing(null)}
      />
    );
  }
  return (
    <ListSection>
      <ListActionRow
        label={gt`Add word`}
        icon="plus"
        disabled={saving || words.length >= 100}
        onPress={() => setEditing("new")}
      />
      {words.map((entry) => (
        <View key={entry.term} className="border-t border-border-subtle">
          <ListRow
            label={entry.term}
            description={entry.aliases.join(", ")}
            disabled={saving}
            onPress={() => setEditing(entry)}
          />
        </View>
      ))}
    </ListSection>
  );
}

function sameWord(left: Word, right: Word) {
  return (
    left.term === right.term &&
    left.aliases.length === right.aliases.length &&
    left.aliases.every((alias, index) => alias === right.aliases[index])
  );
}

function WordEditor({
  words,
  entry,
  saving,
  onSave,
  onCancel,
}: {
  words: SpeechCustomWords;
  entry: Word | undefined;
  saving: boolean;
  onSave: (words: SpeechCustomWords) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const index = entry ? words.findIndex((current) => sameWord(current, entry)) : words.length;
  const conflict = index < 0 || index >= 100;
  const [term, setTerm] = useState(entry?.term ?? "");
  const [aliases, setAliases] = useState(entry?.aliases ?? []);
  const updated = {
    term: term === entry?.term ? term : term.trim(),
    aliases: aliases
      .map((alias, i) => (alias === entry?.aliases[i] ? alias : alias.trim()))
      .filter(Boolean),
  };
  const next = [...words];
  if (!conflict) next[index] = updated;
  const valid = isDictionary(next);
  const canSave = !saving && !conflict && valid && (!entry || !sameWord(entry, updated));
  const fields = aliasSlots.slice(0, aliases.length + (aliases.at(-1) === "" ? 0 : 1));
  const title = gt`Word or phrase`;
  return (
    <>
      <ListSection title={title}>
        <View className="px-4 py-3">
          <TextInput
            accessibilityLabel={title}
            value={term}
            editable={!saving}
            onChangeText={setTerm}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={50}
            className="rounded-lg bg-background px-3 py-2 text-foreground"
          />
        </View>
      </ListSection>
      <ListSection title={gt`Aliases`} footer={gt`Clear an alias to remove it.`}>
        <View className="gap-3 px-4 py-3">
          {fields.map((position) => (
            <TextInput
              key={position}
              accessibilityLabel={gt`Alias ${{ number: position + 1 }}`}
              placeholder={gt`Add an alias`}
              value={aliases[position] ?? ""}
              editable={!saving}
              onChangeText={(text) =>
                setAliases((current) => {
                  const next = [...current];
                  next[position] = text;
                  return next;
                })
              }
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={50}
              className="rounded-lg bg-background px-3 py-2 text-foreground"
            />
          ))}
        </View>
      </ListSection>
      <ListSection
        footer={
          saving
            ? undefined
            : conflict
              ? gt`The dictionary changed. Reopen it to edit the latest version.`
              : term.trim() && !valid
                ? gt`Words and aliases must be unique.`
                : undefined
        }
      >
        <ListActionRow
          label={gt`Save`}
          loading={saving}
          disabled={!canSave}
          onPress={() => {
            if (canSave) onSave(next);
          }}
        />
        {entry && (
          <View className="border-t border-border-subtle">
            <ListActionRow
              label={gt`Remove`}
              disabled={conflict || saving}
              tone="danger"
              onPress={() =>
                Dialog.confirm({
                  title: gt`Remove ${{ name: entry.term }}?`,
                  confirmText: gt`Remove`,
                  destructive: true,
                  onConfirm: () => onSave(words.filter((_, i) => i !== index)),
                })
              }
            />
          </View>
        )}
      </ListSection>
      <ListSection>
        <ListActionRow label={gt`Cancel`} disabled={saving} onPress={onCancel} />
      </ListSection>
    </>
  );
}
