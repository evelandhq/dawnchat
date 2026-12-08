"use client";

import { useEffect, useState } from "react";
import { signInEnding, type Interaction } from "eve/react";
import type {
  EveInteractionPart,
  EveMessage,
  EveMessagePart,
  EveToolPart,
} from "eve/react";
import { APPROVE_OPTION_ID, DENY_OPTION_ID, type Answer } from "eve/events";
import {
  ArrowRightIcon,
  ArrowUpIcon,
  BookOpenIcon,
  CheckIcon,
  CheckCircleIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  XCircleIcon,
} from "lucide-react";

import {
  Attachment,
  AttachmentInfo,
  AttachmentPreview,
  Attachments,
} from "@/components/ai-elements/attachments";
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from "@/components/ai-elements/confirmation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import {
  BashToolContent,
  getStatusBadge,
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
  type ToolStatus,
} from "@/components/ai-elements/tool";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { cn } from "@/lib/utils";

type EveFilePart = Extract<EveMessagePart, { type: "file" }>;
type InteractionOption = NonNullable<Interaction["request"]["options"]>[number];

/** What the thread lets a person do about the interactions a turn opened. */
export type InteractionControls = {
  /** False while the thread cannot send at all: read-only or completed. */
  canRespond: boolean;
  /** Answers held back until every open interaction of their turn has one, by interaction ID. */
  drafts: ReadonlyMap<string, Answer>;
  respond: (answer: Answer) => void | Promise<void>;
  /** The interactions belong to a session that is over: none of them is open any more. */
  sessionOver?: boolean;
};

type EveMessageViewProps = {
  interactions: InteractionControls;
  isStreaming: boolean;
  message: EveMessage;
};

export function EveMessageView({
  interactions,
  isStreaming,
  message,
}: EveMessageViewProps): React.ReactElement {
  const lastTextIndex = message.parts.reduce(
    (last, part, index) => (part.type === "text" ? index : last),
    -1,
  );

  return (
    <Message
      data-optimistic={message.metadata?.optimistic ? "true" : undefined}
      from={message.role}
    >
      <MessageContent>
        {message.parts.map((part, index) => (
          <EveMessagePartView
            interactions={interactions}
            key={partKey(part, index)}
            part={part}
            showCaret={isStreaming && message.role === "assistant" && index === lastTextIndex}
          />
        ))}
      </MessageContent>
    </Message>
  );
}

function EveMessagePartView({
  interactions,
  part,
  showCaret,
}: {
  interactions: InteractionControls;
  part: EveMessagePart;
  showCaret: boolean;
}): React.ReactNode {
  switch (part.type) {
    case "text":
      return (
        <MessageResponse caret="block" isAnimating={showCaret}>
          {part.text}
        </MessageResponse>
      );
    case "reasoning":
      return (
        <Reasoning defaultOpen={part.state === "streaming"} isStreaming={part.state === "streaming"}>
          <ReasoningTrigger />
          <ReasoningContent>{part.text}</ReasoningContent>
        </Reasoning>
      );
    case "file":
      return <FilePart part={part} />;
    case "interaction":
      return <InteractionView interaction={part} interactions={interactions} />;
    case "tool":
      if (part.hidden) return null;
      return part.kind === "skill" ? (
        <SkillPart interactions={interactions} part={part} />
      ) : (
        <ToolPartView interactions={interactions} part={part} />
      );
  }
}

function ToolPartView({
  interactions,
  part,
}: {
  interactions: InteractionControls;
  part: EveToolPart;
}): React.ReactElement {
  const state = toolStatus(part);
  const [open, setOpen] = useState(state === "approval-requested");
  const isQuestion = part.interaction?.request.kind === "question";

  useEffect(() => {
    if (state === "approval-requested") {
      setOpen(true);
    }
  }, [state]);

  return (
    <Tool onOpenChange={setOpen} open={open}>
      <ToolHeader
        state={state}
        title={part.label || part.name}
        toolName={part.name}
        type="dynamic-tool"
      />
      <ToolContent>
        {part.state === "streaming" ? (
          <ToolInput input={undefined} inputText={part.inputText} />
        ) : part.name === "bash" ? (
          <BashToolContent
            errorText={part.error?.message}
            input={part.input}
            output={part.output}
          />
        ) : isQuestion ? null : (
          <ToolInput input={part.input} />
        )}
        {part.interaction ? (
          <InteractionView interaction={part.interaction} interactions={interactions} />
        ) : null}
        {part.name === "bash" || isQuestion ? null : (
          <ToolOutput errorText={part.error?.message} output={part.output} />
        )}
      </ToolContent>
    </Tool>
  );
}

/**
 * A skill load renders as a name and a lifecycle badge, with no expandable
 * body: the call's output is the agent's own instruction text, which must
 * never reach the transcript. Eve's own dev TUI and Slack channel present it
 * the same way.
 */
function SkillPart({
  interactions,
  part,
}: {
  interactions: InteractionControls;
  part: EveToolPart;
}): React.ReactElement {
  const skill = part.name.trim();

  return (
    <div className="not-prose w-full">
      <div className="flex items-center gap-2 py-0.5 text-muted-foreground">
        <BookOpenIcon className="size-4 text-muted-foreground" />
        <span className="text-sm">
          {part.state === "completed" ? "Loaded" : "Load"} skill
          {skill ? ` · ${skill}` : ""}
        </span>
        {getStatusBadge(toolStatus(part))}
      </div>
      {part.interaction ? (
        <div className="pt-2">
          <InteractionView interaction={part.interaction} interactions={interactions} />
        </div>
      ) : null}
    </div>
  );
}

/** Maps Eve's call state onto the AI Elements tool status the shared components render. */
function toolStatus(part: EveToolPart): ToolStatus {
  switch (part.state) {
    case "streaming":
      return "input-streaming";
    case "approval":
      return "approval-requested";
    case "completed":
      return "output-available";
    case "failed":
      return "output-error";
    case "rejected":
      return "output-denied";
    case "cancelled":
      return "input-dismissed";
    case "requested":
    case "running":
    case "blocked":
      return "input-available";
  }
}

function FilePart({ part }: { part: EveFilePart }): React.ReactElement {
  const data = {
    id: `file:${part.filename ?? part.url ?? part.mediaType}`,
    type: "file" as const,
    filename: part.filename,
    mediaType: part.mediaType,
    url: part.url ?? "",
  };
  const content = (
    <Attachments className="min-w-0 max-w-full" variant="inline">
      <Attachment className="h-auto max-w-full py-1.5" data={data}>
        <AttachmentPreview />
        <AttachmentInfo showMediaType />
        {part.url ? (
          <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
        ) : null}
      </Attachment>
    </Attachments>
  );

  return part.url ? (
    <a
      className="block min-w-0 max-w-full"
      href={part.url}
      rel="noreferrer"
      target="_blank"
    >
      {content}
    </a>
  ) : (
    content
  );
}

/**
 * One interaction a turn opened: a sign-in renders as its connection card,
 * anything else as a confirmation card with the request's options and, where
 * it takes text, a reply field.
 */
function InteractionView({
  interaction,
  interactions,
}: {
  interaction: Interaction;
  interactions: InteractionControls;
}): React.ReactElement {
  if (interaction.request.kind === "sign-in") {
    return <SignInPart interaction={interaction} sessionOver={interactions.sessionOver ?? false} />;
  }
  const open = interaction.status === "open";
  // An open interaction can already hold the answer this thread submitted; it
  // stays open until Eve settles it.
  const submitted = interaction.answer;
  const draft = interactions.drafts.get(interaction.interactionId);
  const shown = submitted ?? draft;
  const options = interactionOptions(interaction);
  const selectedOption = options.find((option) => option.id === shown?.optionId);

  return (
    <Confirmation
      approval={{ id: interaction.interactionId }}
      state={open && !submitted ? "approval-requested" : "approval-responded"}
    >
      <ConfirmationTitle>{interaction.request.prompt}</ConfirmationTitle>
      {open && !submitted ? (
        // A draft keeps its controls: the rest of the turn's interactions may
        // still be unanswered, and an answer is not final until each has one.
        <ConfirmationRequest>
          <InteractionControlsView
            canRespond={interactions.canRespond}
            draft={draft}
            interaction={interaction}
            onAnswer={interactions.respond}
            options={options}
          />
        </ConfirmationRequest>
      ) : null}
      {shown ? (
        <p className="text-sm font-medium">
          {submitted ? "Responded" : "Selected"}:{" "}
          {selectedOption?.label ?? shown.text ?? shown.optionId}
        </p>
      ) : !open ? (
        <p className="text-sm text-muted-foreground">{outcomeLabel(interaction)}</p>
      ) : null}
    </Confirmation>
  );
}

/** An approval may carry no options of its own; Eve then expects its fixed approve and deny ids. */
function interactionOptions(interaction: Interaction): readonly InteractionOption[] {
  const { request } = interaction;
  if (request.options?.length) return request.options;
  if (request.kind !== "approval") return [];
  return [
    { id: APPROVE_OPTION_ID, label: "Approve", style: "primary" },
    { id: DENY_OPTION_ID, label: "Deny", style: "danger" },
  ];
}

function outcomeLabel(interaction: Interaction): string {
  switch (interaction.outcome) {
    case "accepted":
      return "Answered";
    case "declined":
      return "Declined";
    case "expired":
      return "Expired";
    default:
      return "Dismissed";
  }
}

function InteractionControlsView({
  canRespond,
  draft,
  interaction,
  onAnswer,
  options,
}: {
  canRespond: boolean;
  draft: Answer | undefined;
  interaction: Interaction;
  onAnswer: (answer: Answer) => void | Promise<void>;
  options: readonly InteractionOption[];
}): React.ReactElement {
  const [text, setText] = useState(draft?.text ?? "");
  const { interactionId, request } = interaction;
  const acceptsText =
    request.display === "text" || request.allowFreeform === true || options.length === 0;

  const submitText = (): void => {
    const response = text.trim();
    if (!response || !canRespond) {
      return;
    }
    void onAnswer({ interactionId, text: response });
  };

  // Blur is the commit the user actually performs when moving to the next
  // card: first-time text must land in the drafts or a multi-question turn
  // never completes, and text edited after its draft landed must re-commit or
  // the field shows one answer while the wire carries another.
  const commitTextOnBlur = (): void => {
    const response = text.trim();
    if (!canRespond || !response || response === draft?.text) {
      return;
    }
    void onAnswer({ interactionId, text: response });
  };

  return (
    <div className="flex flex-col gap-3 pt-2">
      {options.length ? (
        <ConfirmationActions className="w-full flex-col items-stretch self-stretch">
          {options.map((option, index) => (
            <ConfirmationAction
              aria-label={option.label}
              aria-pressed={draft?.optionId === option.id}
              className={cn(
                "h-auto min-h-11 w-full justify-start gap-3 whitespace-normal px-3 py-2.5 text-left",
                draft?.optionId === option.id && "ring-2 ring-ring ring-offset-1",
              )}
              disabled={!canRespond}
              key={option.id}
              onClick={() => {
                void onAnswer({ interactionId, optionId: option.id });
              }}
              variant={
                option.style === "danger"
                  ? "destructive"
                  : option.style === "primary"
                    ? "default"
                    : "outline"
              }
            >
              <span className="w-5 shrink-0 text-center font-mono text-muted-foreground text-xs tabular-nums">
                {index + 1}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium text-sm">{option.label}</span>
                {option.description ? (
                  <span className="text-muted-foreground text-xs leading-relaxed">
                    {option.description}
                  </span>
                ) : null}
              </span>
              {draft?.optionId === option.id ? (
                <CheckIcon className="size-4 shrink-0" data-icon="inline-end" />
              ) : (
                <ArrowRightIcon
                  className="size-4 shrink-0 text-muted-foreground"
                  data-icon="inline-end"
                />
              )}
            </ConfirmationAction>
          ))}
        </ConfirmationActions>
      ) : null}
      {acceptsText ? (
        <InputGroup>
          <InputGroupTextarea
            aria-label="Response"
            className="max-h-40 min-h-20"
            disabled={!canRespond}
            onBlur={commitTextOnBlur}
            onChange={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                submitText();
              }
            }}
            placeholder="Type a response…"
            value={text}
          />
          <InputGroupAddon align="block-end" className="justify-end pt-0">
            <InputGroupButton
              aria-label="Submit response"
              disabled={!canRespond || text.trim().length === 0}
              onClick={submitText}
              size="icon-sm"
              variant="default"
            >
              <ArrowUpIcon data-icon="inline-end" />
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      ) : null}
    </div>
  );
}

/** A connection the agent asked the person to authorize; Eve settles it from the provider's callback. */
function SignInPart({
  interaction,
  sessionOver,
}: {
  interaction: Interaction;
  sessionOver: boolean;
}): React.ReactElement {
  const signIn = interaction.request.signIn;
  const displayName = signIn?.displayName ?? signIn?.name ?? "Connection";
  const open = interaction.status === "open" && !sessionOver;
  const ending = interaction.outcome ? signInEnding(interaction.outcome) : undefined;
  const connected = ending === "connected";
  const Icon = open ? KeyRoundIcon : connected ? CheckCircleIcon : XCircleIcon;
  const instructions = signIn?.instructions;
  const ended = `${displayName} authorization ${ending ?? "ended"}`;
  const title = open
    ? `Authorization required · ${displayName}`
    : connected
      ? `${displayName} connected`
      : ended;
  const description = open
    ? interaction.request.prompt
    : connected
      ? `${displayName} connected.`
      : `${ended}${interaction.reason ? ` (${interaction.reason})` : ""}.`;

  return (
    <Alert
      className={cn(
        open
          ? "border-blue-500/30 bg-blue-500/5"
          : connected
            ? "border-emerald-500/30 bg-emerald-500/5"
            : "border-destructive/30 bg-destructive/5",
      )}
    >
      <Icon className="size-4" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-3">
        <p>{description}</p>
        {open && instructions && instructions !== interaction.request.prompt ? (
          <p>{instructions}</p>
        ) : null}
        {open && signIn?.userCode ? (
          <div className="flex items-center gap-2">
            <span>Code</span>
            <code className="rounded-md bg-background px-2 py-1 font-mono text-foreground">
              {signIn.userCode}
            </code>
          </div>
        ) : null}
        {open && signIn?.url ? (
          <Button asChild size="sm">
            <a href={signIn.url} rel="noreferrer" target="_blank">
              <ExternalLinkIcon className="size-3" />
              Authorize {displayName}
            </a>
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function partKey(part: EveMessagePart, index: number): string {
  switch (part.type) {
    case "interaction":
      return `interaction:${part.interactionId}`;
    case "tool":
      return `tool:${part.callId}`;
    default:
      return part.type === "text" || part.type === "reasoning"
        ? (part.id ?? `${part.type}:${index}`)
        : `${part.type}:${index}`;
  }
}
