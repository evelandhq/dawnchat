import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { EveMessage, EveMessagePart, EveToolPart, Interaction } from "eve/react";
import type { Answer } from "eve/events";

import { EveMessageView, type InteractionControls } from "@/components/eve-message";

const SKILL_BODY = "# Deploy\nInternal step 1: ssh into the release box.";

function message(part: EveMessagePart): EveMessage {
  return { id: "msg_1", parts: [part], role: "assistant" };
}

function toolPart(overrides: Partial<Record<keyof EveToolPart, unknown>> = {}): EveToolPart {
  return {
    type: "tool",
    callId: "call_1",
    stepIndex: 0,
    kind: "skill",
    name: "deploy",
    label: "deploy",
    state: "completed",
    input: {},
    output: SKILL_BODY,
    ...overrides,
  } as EveToolPart;
}

function controls(overrides: Partial<InteractionControls> = {}): InteractionControls {
  return {
    canRespond: false,
    drafts: new Map<string, Answer>(),
    respond: vi.fn(),
    ...overrides,
  };
}

function renderPart(part: EveMessagePart, interactions = controls()): void {
  render(
    React.createElement(EveMessageView, {
      interactions,
      isStreaming: false,
      message: message(part),
    }),
  );
}

describe("EveMessageView skill loads", () => {
  it("names the loaded skill without rendering its instructions", () => {
    renderPart(toolPart());

    expect(screen.getByText(/Loaded skill · deploy/u)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Internal step 1");
    expect(screen.queryByText("Parameters")).not.toBeInTheDocument();
    expect(screen.queryByText("Result")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("hides the failure text a missing skill reports", () => {
    renderPart(
      toolPart({
        error: {
          code: "SKILL_NOT_FOUND",
          message: 'No skill named "deploy". Available skills: deploy-prod, rollback.',
        },
        output: undefined,
        state: "failed",
      }),
    );

    expect(screen.getByText(/Load skill · deploy/u)).toBeInTheDocument();
    expect(screen.getByText("Error")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Available skills");
  });

  it("leaves out a call its tool set hides from activity", () => {
    renderPart(toolPart({ hidden: true, kind: "tool", name: "read_file" }));

    expect(document.body.textContent).toBe("");
  });

  it("still expands other tools", () => {
    renderPart(
      toolPart({
        kind: "tool",
        input: { path: "/etc/hosts" },
        label: "read_file",
        name: "read_file",
        output: "127.0.0.1 localhost",
      }),
    );

    expect(screen.getByRole("button", { name: /read_file/u })).toBeInTheDocument();
  });

  it("renders completed tools as compact inline activity", () => {
    renderPart(
      toolPart({
        kind: "tool",
        input: { path: "/etc/hosts" },
        label: "read_file",
        name: "read_file",
        output: "127.0.0.1 localhost",
      }),
    );

    const trigger = screen.getByRole("button", { name: /read_file/u });
    expect(trigger.parentElement).not.toHaveClass("border");
    expect(screen.queryByText("Completed")).not.toBeInTheDocument();
  });

  it("shows active tool status without expanding the details", () => {
    renderPart(
      toolPart({ kind: "tool", label: "read_file", name: "read_file", output: undefined, state: "running" }),
    );

    expect(screen.getByText("Running")).toBeInTheDocument();
  });

  it("renders bash calls as a copyable terminal transcript", () => {
    renderPart(
      toolPart({
        kind: "tool",
        input: { command: "pnpm test" },
        label: "bash",
        name: "bash",
        output: {
          stdout: "12 tests passed",
          stderr: "1 snapshot changed",
          exitCode: 2,
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /bash/u }));

    expect(screen.getByText("$ pnpm test")).toBeInTheDocument();
    expect(screen.getByText("12 tests passed")).toBeInTheDocument();
    expect(screen.getByText("1 snapshot changed")).toBeInTheDocument();
    expect(screen.getByText("Exited with code 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy terminal transcript" })).toBeInTheDocument();
    expect(screen.queryByText("Parameters")).not.toBeInTheDocument();
    expect(screen.queryByText("Result")).not.toBeInTheDocument();
  });
});

describe("EveMessageView interactions", () => {
  const question: Interaction = {
    interactionId: "int_rollout",
    turnId: "turn_1",
    stepIndex: 0,
    request: {
      kind: "question",
      prompt: "How should we roll this out?",
      display: "select",
      options: [{ id: "gradual", label: "Gradual rollout" }],
    },
    status: "open",
  };

  it("opens a call's approval and answers with Eve's approve option", () => {
    const respond = vi.fn();
    const approval: Interaction = {
      interactionId: "int_approve",
      turnId: "turn_1",
      stepIndex: 0,
      request: { kind: "approval", prompt: "Delete the record?" },
      status: "open",
    };
    renderPart(
      toolPart({
        kind: "tool",
        input: { id: "rec_1" },
        interaction: approval,
        label: "delete_record",
        name: "delete_record",
        output: undefined,
        state: "approval",
      }),
      controls({ canRespond: true, respond }),
    );

    expect(screen.getByRole("button", { name: /delete_record/u })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    expect(respond).toHaveBeenCalledWith({ interactionId: "int_approve", optionId: "approve" });
  });

  it("shows the options of an open question and the answer once settled", () => {
    const respond = vi.fn();
    const { rerender } = render(
      React.createElement(EveMessageView, {
        interactions: controls({ canRespond: true, respond }),
        isStreaming: false,
        message: message({ ...question, type: "interaction" }),
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Gradual rollout" }));
    expect(respond).toHaveBeenCalledWith({ interactionId: "int_rollout", optionId: "gradual" });

    rerender(
      React.createElement(EveMessageView, {
        interactions: controls({ canRespond: true, respond }),
        isStreaming: false,
        message: message({
          ...question,
          type: "interaction",
          status: "settled",
          outcome: "accepted",
          answer: { interactionId: "int_rollout", optionId: "gradual" },
        }),
      }),
    );

    expect(screen.queryByRole("button", { name: "Gradual rollout" })).not.toBeInTheDocument();
    expect(screen.getByText(/Responded:/u)).toHaveTextContent("Responded: Gradual rollout");
  });

  it("keeps a draft's controls until the rest of the turn is answered", () => {
    renderPart(
      { ...question, type: "interaction" },
      controls({
        canRespond: true,
        drafts: new Map([["int_rollout", { interactionId: "int_rollout", optionId: "gradual" }]]),
      }),
    );

    expect(screen.getByRole("button", { name: "Gradual rollout" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText(/Selected:/u)).toHaveTextContent("Selected: Gradual rollout");
  });

  it("asks the person to authorize a sign-in", () => {
    renderPart({
      interactionId: "int_signin",
      turnId: "turn_1",
      stepIndex: 0,
      request: {
        kind: "sign-in",
        prompt: "Connect GitHub to continue.",
        signIn: { name: "github", displayName: "GitHub", url: "https://github.com/login" },
      },
      status: "open",
      type: "interaction",
    });

    expect(screen.getByText("Authorization required · GitHub")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Authorize GitHub/u })).toHaveAttribute(
      "href",
      "https://github.com/login",
    );
  });
});
