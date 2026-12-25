//! An agent's form (`elicitation/create`) read as questions, and the user's answers written back as its content.

use std::collections::{BTreeMap, HashMap, HashSet};

use agent_client_protocol::v1::schema::{ElicitationContentValue, ElicitationPropertySchema, ElicitationSchema, EnumOption, Meta, MultiSelectItems};

use super::event::{Question, QuestionAnswer, QuestionKind, QuestionOption};

#[derive(Debug)]
pub(super) struct Form {
    pub questions: Vec<Question>,
    /// The field that takes the user's own words, by the choice question it stands beside.
    own: HashMap<String, String>,
}

impl Form {
    /// The form's questions in order; None when it has none or a field Ely has no input for.
    pub fn read(schema: &ElicitationSchema, message: &str) -> Option<Self> {
        let fields = &schema.properties;
        let own: HashMap<String, String> = fields.keys().filter_map(|name| Some((beside(fields, name)?, name.clone()))).collect();
        let notes: HashSet<&String> = own.values().collect();
        let required = schema.required.as_deref().unwrap_or_default();
        let mut names: Vec<&String> = fields.keys().filter(|name| !notes.contains(name)).collect();
        names.sort_by_key(|name| (required.iter().position(|r| r == *name).unwrap_or(usize::MAX), numbered(name)));
        let message = (names.len() == 1).then_some(message);
        let questions: Vec<Question> = names
            .into_iter()
            .map(|name| {
                let asked = question(name, fields.get(name)?, message)?;
                let note = own.get(name).and_then(|note| fields.get(note));
                let secret = asked.secret || matches!(note, Some(ElicitationPropertySchema::String(s)) if secret(s.meta.as_ref()));
                Some(Question { custom: own.contains_key(name), required: required.contains(name), secret, ..asked })
            })
            .collect::<Option<_>>()?;
        (!questions.is_empty()).then_some(Self { questions, own })
    }

    /// The content that carries `answers`, or why the form does not take them.
    pub fn content(&self, answers: &[QuestionAnswer]) -> Result<BTreeMap<String, ElicitationContentValue>, String> {
        let mut content = BTreeMap::new();
        let mut seen = HashSet::new();
        for answer in answers {
            let id = &answer.id;
            let Some(question) = self.questions.iter().find(|q| q.id == *id) else { return Err(format!("no question {id}")) };
            if !seen.insert(id) {
                return Err(format!("question {id} answered twice"));
            }
            let picked: HashSet<&String> = answer.picked.iter().collect();
            if picked.len() != answer.picked.len() || !picked.iter().all(|p| question.options.iter().any(|o| o.value == **p)) {
                return Err(format!("question {id} does not offer what was picked"));
            }
            match (question.kind, answer.picked.as_slice()) {
                (_, []) => {}
                (QuestionKind::Multi, picked) => _ = content.insert(id.clone(), picked.to_vec().into()),
                (_, [one]) => _ = content.insert(id.clone(), one.clone().into()),
                _ => return Err(format!("question {id} takes one option")),
            }
            if let Some(text) = words(answer) {
                let field = if question.kind == QuestionKind::Text { Some(id) } else { self.own.get(id) };
                let field = field.ok_or_else(|| format!("question {id} takes no words of the user's own"))?;
                content.insert(field.clone(), text.into());
            }
        }
        let missing = self.questions.iter().find(|q| q.required && !answers.iter().any(|a| a.id == q.id && answered(a)));
        missing.map_or(Ok(content), |q| Err(format!("question {} needs an answer", q.id)))
    }

    /// What the thread keeps of `answers`: those given, without the ones to secret questions.
    pub fn kept(&self, answers: &[QuestionAnswer]) -> Vec<QuestionAnswer> {
        let secret = |a: &QuestionAnswer| self.questions.iter().any(|q| q.id == a.id && q.secret);
        answers.iter().filter(|a| answered(a) && !secret(a)).cloned().collect()
    }
}

fn words(answer: &QuestionAnswer) -> Option<&str> {
    answer.text.as_deref().map(str::trim).filter(|t| !t.is_empty())
}

fn answered(answer: &QuestionAnswer) -> bool {
    !answer.picked.is_empty() || words(answer).is_some()
}

/// The choice question the text field `name` takes the user's own words for: codex names it in `_meta`, claude calls the field `<question>_custom`.
fn beside(fields: &BTreeMap<String, ElicitationPropertySchema>, name: &str) -> Option<String> {
    let ElicitationPropertySchema::String(field) = fields.get(name)? else { return None };
    let base = match codex(field.meta.as_ref()).and_then(|m| m.get("questionId")) {
        Some(id) => id.as_str()?,
        None => name.strip_suffix("_custom")?,
    };
    let choice = match fields.get(base)? {
        ElicitationPropertySchema::String(s) => s.one_of.is_some() || s.enum_values.is_some(),
        ElicitationPropertySchema::Array(_) => true,
        _ => false,
    };
    (choice && field.one_of.is_none() && field.enum_values.is_none()).then(|| base.to_owned())
}

/// A name's sort key: the schema keeps no order, and `question_10` comes after `question_2`.
fn numbered(name: &str) -> (&str, u64, &str) {
    let head = name.trim_end_matches(|c: char| c.is_ascii_digit());
    (head, name[head.len()..].parse().unwrap_or(0), name)
}

fn codex(meta: Option<&Meta>) -> Option<&serde_json::Value> {
    meta?.get("codex")
}

fn secret(meta: Option<&Meta>) -> bool {
    codex(meta).and_then(|c| c.get("isSecret")).and_then(serde_json::Value::as_bool).unwrap_or(false)
}

/// The question a field asks, or None for a type Ely has no input for; `message` is the form's when this is its only question.
fn question(name: &str, field: &ElicitationPropertySchema, message: Option<&str>) -> Option<Question> {
    let (title, description, meta, kind, options) = match field {
        ElicitationPropertySchema::String(s) => {
            let options = s.one_of.as_ref().map(|o| titled(o)).or_else(|| s.enum_values.as_ref().map(|v| plain(v)));
            let kind = if options.is_some() { QuestionKind::Single } else { QuestionKind::Text };
            (&s.title, &s.description, s.meta.as_ref(), kind, options.unwrap_or_default())
        }
        ElicitationPropertySchema::Array(a) => {
            let options = match &a.items {
                MultiSelectItems::String(items) => plain(&items.values),
                MultiSelectItems::Titled(items) => titled(&items.options),
                _ => return None,
            };
            (&a.title, &a.description, a.meta.as_ref(), QuestionKind::Multi, options)
        }
        _ => return None,
    };
    if kind != QuestionKind::Text && options.is_empty() {
        return None;
    }
    let full = |s: &Option<String>| s.clone().filter(|s| !s.trim().is_empty());
    let (title, description, codex) = (full(title), full(description), codex(meta));
    // codex puts the question in the title and its short name in the description; the others the other way round.
    let (header, text) = if codex.is_some() { (description, title) } else { (title, description) };
    let message = message.filter(|m| !m.trim().is_empty()).map(str::to_owned);
    let (header, text) = match text.or(message) {
        Some(text) => (header.filter(|h| *h != text), text),
        None => (None, header.unwrap_or_else(|| name.to_owned())),
    };
    Some(Question { id: name.to_owned(), kind, header, text, options, custom: false, required: false, secret: secret(meta) })
}

fn titled(options: &[EnumOption]) -> Vec<QuestionOption> {
    options.iter().map(|o| QuestionOption { value: o.value.clone(), label: o.title.clone(), description: o.description.clone() }).collect()
}

fn plain(values: &[String]) -> Vec<QuestionOption> {
    values.iter().map(|v| QuestionOption { value: v.clone(), label: v.clone(), description: None }).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn read(schema: Value, message: &str) -> Option<Form> {
        Form::read(&serde_json::from_value(schema).unwrap(), message)
    }

    fn answer(id: &str, picked: &[&str], text: Option<&str>) -> QuestionAnswer {
        QuestionAnswer { id: id.into(), picked: picked.iter().map(|p| (*p).to_owned()).collect(), text: text.map(str::to_owned) }
    }

    fn option(label: &str, description: Option<&str>) -> QuestionOption {
        QuestionOption { value: label.into(), label: label.into(), description: description.map(str::to_owned) }
    }

    /// The form claude-agent-acp 0.118.0 sends for AskUserQuestion with two questions.
    fn claude() -> Value {
        json!({"type": "object", "properties": {
            "question_0": {"type": "string", "title": "Color", "description": "Which color?", "oneOf": [{"const": "Red", "title": "Red", "description": "warm"}, {"const": "Blue", "title": "Blue"}]},
            "question_0_custom": {"type": "string", "title": "Other", "description": "Type your own answer"},
            "question_1": {"type": "array", "title": "Sizes", "description": "Which sizes?", "items": {"anyOf": [{"const": "S", "title": "S"}, {"const": "L", "title": "L"}]}},
            "question_1_custom": {"type": "string", "title": "Other", "description": "Type your own answer"},
        }})
    }

    #[test]
    fn claudes_form_reads_as_its_questions_and_takes_picks_and_own_words() {
        let form = read(claude(), "Please answer the following questions.").unwrap();
        let ask = |id: &str, kind, header: &str, text: &str, options| Question {
            id: id.into(), kind, header: Some(header.into()), text: text.into(), options, custom: true, required: false, secret: false,
        };
        assert_eq!(form.questions, [
            ask("question_0", QuestionKind::Single, "Color", "Which color?", vec![option("Red", Some("warm")), option("Blue", None)]),
            ask("question_1", QuestionKind::Multi, "Sizes", "Which sizes?", vec![option("S", None), option("L", None)]),
        ]);
        let content = form.content(&[answer("question_0", &[], Some(" green ")), answer("question_1", &["S", "L"], Some("XL"))]).unwrap();
        assert_eq!(serde_json::to_value(content).unwrap(), json!({"question_0_custom": "green", "question_1": ["S", "L"], "question_1_custom": "XL"}));
        assert_eq!(form.content(&[]).unwrap(), BTreeMap::new(), "every question may be skipped");
    }

    #[test]
    fn a_single_claude_question_takes_its_text_from_the_message() {
        let form = read(json!({"type": "object", "properties": {"question_0": {"type": "string", "title": "Color", "oneOf": [{"const": "Red", "title": "Red"}]}}}), "Which color?").unwrap();
        assert_eq!((form.questions[0].header.as_deref(), form.questions[0].text.as_str(), form.questions[0].custom), (Some("Color"), "Which color?", false));
    }

    /// The form codex-acp 2.16.0 sends: question in the title, note field named in `_meta`, order only in `required`.
    #[test]
    fn codexs_form_keeps_its_order_and_its_secret_answer_out_of_the_thread() {
        let codex = |other: bool, secret: bool| json!({"codex": {"isOther": other, "isSecret": secret}});
        let form = read(json!({"type": "object", "required": ["size", "key"], "properties": {
            "key": {"type": "string", "title": "API key?", "description": "Key", "_meta": codex(false, true)},
            "size": {"type": "string", "title": "Which size?", "description": "Size", "oneOf": [{"const": "S", "title": "S"}], "_meta": codex(true, false)},
            "size_note": {"type": "string", "title": "Additional answer or note", "_meta": {"codex": {"questionId": "size", "role": "user_note", "isSecret": false}}},
        }}), "Codex needs your input to continue.").unwrap();
        let read: Vec<_> = form.questions.iter().map(|q| (q.id.as_str(), q.kind, q.header.as_deref(), q.text.as_str(), q.custom, q.required, q.secret)).collect();
        assert_eq!(read, [
            ("size", QuestionKind::Single, Some("Size"), "Which size?", true, true, false),
            ("key", QuestionKind::Text, Some("Key"), "API key?", false, true, true),
        ]);
        let answers = [answer("size", &[], Some("M")), answer("key", &[], Some("hunter2"))];
        assert_eq!(serde_json::to_value(form.content(&answers).unwrap()).unwrap(), json!({"size_note": "M", "key": "hunter2"}));
        assert_eq!(form.kept(&answers), answers[..1]);
        assert_eq!(form.content(&answers[..1]).unwrap_err(), "question key needs an answer");
    }

    /// Either half of a question, its options or the field for the user's own words, makes the whole answer secret.
    #[test]
    fn a_question_is_secret_when_its_options_or_its_note_are() {
        for (options, note) in [(false, false), (true, false), (false, true), (true, true)] {
            let form = read(json!({"type": "object", "properties": {
                "q": {"type": "string", "title": "Q?", "oneOf": [{"const": "A", "title": "A"}], "_meta": {"codex": {"isSecret": options}}},
                "q_note": {"type": "string", "_meta": {"codex": {"questionId": "q", "isSecret": note}}},
            }}), "").unwrap();
            let answers = [answer("q", &["A"], Some("hunter2"))];
            assert_eq!(form.questions[0].secret, options || note);
            assert_eq!(form.kept(&answers).is_empty(), options || note, "options {options}, note {note}");
        }
    }

    #[test]
    fn answers_the_form_does_not_offer_are_refused() {
        let form = read(claude(), "").unwrap();
        for (answers, why) in [
            (vec![answer("question_9", &["Red"], None)], "no question question_9"),
            (vec![answer("question_0_custom", &[], Some("x"))], "no question question_0_custom"),
            (vec![answer("question_0", &["Green"], None)], "question question_0 does not offer what was picked"),
            (vec![answer("question_0", &["Red", "Blue"], None)], "question question_0 takes one option"),
            (vec![answer("question_1", &["S", "S"], None)], "question question_1 does not offer what was picked"),
            (vec![answer("question_0", &["Red"], None), answer("question_0", &["Blue"], None)], "question question_0 answered twice"),
        ] {
            assert_eq!(form.content(&answers).unwrap_err(), why);
        }
        let closed = read(json!({"type": "object", "properties": {"c": {"type": "string", "enum": ["a"]}}}), "").unwrap();
        assert_eq!(closed.content(&[answer("c", &[], Some("b"))]).unwrap_err(), "question c takes no words of the user's own");
    }

    #[test]
    fn a_form_with_a_field_ely_has_no_input_for_is_not_read() {
        for kind in ["number", "integer", "boolean", "_custom"] {
            assert!(read(json!({"type": "object", "properties": {"a": {"type": "string"}, "b": {"type": kind}}}), "").is_none(), "{kind}");
        }
        assert!(read(json!({"type": "object", "properties": {}}), "").is_none());
        assert!(read(json!({"type": "object", "properties": {"a": {"type": "string", "enum": []}}}), "").is_none());
    }

    #[test]
    fn numbered_questions_are_asked_in_number_order() {
        let fields: serde_json::Map<String, Value> = (0..12).map(|i| (format!("question_{i}"), json!({"type": "string"}))).collect();
        let form = read(json!({"type": "object", "properties": fields}), "").unwrap();
        assert_eq!(form.questions.iter().map(|q| q.id.clone()).collect::<Vec<_>>(), (0..12).map(|i| format!("question_{i}")).collect::<Vec<_>>());
    }
}
