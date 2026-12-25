// Written by `cargo test` (core/src/protocol/props.rs): Core's JSON for every request shape and each frame type; `nsh check` type-checks it against the generated types.
import type { Frame } from "./Frame";
import type { Request } from "./Request";

export const requests: Request[] = [
  {
    "id": 0,
    "method": "sessions.list",
    "params": {}
  },
  {
    "id": 1,
    "method": "sessions.list",
    "params": {
      "after": "s"
    }
  },
  {
    "id": 2,
    "method": "session.create",
    "params": {
      "dir": "d",
      "text": "t",
      "goal": false
    }
  },
  {
    "id": 3,
    "method": "session.create",
    "params": {
      "dir": "d",
      "agent": "a",
      "workflow": "w",
      "model": "m",
      "level": "l",
      "text": "t",
      "attach": [
        {
          "kind": "image",
          "mime": "image/png",
          "data": "AA==",
          "name": "n"
        },
        {
          "kind": "image",
          "mime": "image/png",
          "data": "AA=="
        },
        {
          "kind": "file",
          "path": "p"
        }
      ],
      "goal": true,
      "permission": "ask"
    }
  },
  {
    "id": 4,
    "method": "session.send",
    "params": {
      "session": "s",
      "text": "t"
    }
  },
  {
    "id": 5,
    "method": "session.send",
    "params": {
      "session": "s",
      "text": "t",
      "attach": [
        {
          "kind": "file",
          "path": "p"
        },
        {
          "kind": "skill",
          "name": "n"
        }
      ]
    }
  },
  {
    "id": 6,
    "method": "session.stop",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 7,
    "method": "session.commands",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 8,
    "method": "sessions.list",
    "params": {
      "after": "s",
      "lean": true
    }
  },
  {
    "id": 9,
    "method": "session.delete",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 10,
    "method": "session.goal",
    "params": {
      "session": "s",
      "on": true
    }
  },
  {
    "id": 11,
    "method": "session.goal",
    "params": {
      "session": "s",
      "on": false,
      "replace": true,
      "limit": {
        "turns": 3,
        "tokens": 9
      }
    }
  },
  {
    "id": 12,
    "method": "session.goal",
    "params": {
      "session": "s",
      "on": true,
      "limit": {}
    }
  },
  {
    "id": 13,
    "method": "session.config",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 14,
    "method": "session.config",
    "params": {
      "session": "s",
      "model": "m",
      "level": "l",
      "permission": "plan"
    }
  },
  {
    "id": 15,
    "method": "session.swarm",
    "params": {
      "session": "s",
      "workflow": null
    }
  },
  {
    "id": 16,
    "method": "session.swarm",
    "params": {
      "session": "s",
      "workflow": "w"
    }
  },
  {
    "id": 17,
    "method": "session.permit",
    "params": {
      "session": "s",
      "id": "i",
      "option": "o"
    }
  },
  {
    "id": 18,
    "method": "session.permit",
    "params": {
      "session": "s",
      "id": "i",
      "option": "accept",
      "answers": [
        {
          "id": "a",
          "picked": [
            "x"
          ],
          "text": "t"
        },
        {
          "id": "b"
        }
      ]
    }
  },
  {
    "id": 19,
    "method": "session.rewind",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 20,
    "method": "session.rewind",
    "params": {
      "session": "s",
      "turn": 2
    }
  },
  {
    "id": 21,
    "method": "session.update",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 22,
    "method": "session.update",
    "params": {
      "session": "s",
      "title": "t",
      "pinned": true,
      "archived": false,
      "seen": 4
    }
  },
  {
    "id": 23,
    "method": "session.queue",
    "params": {
      "session": "s",
      "id": "q",
      "action": {
        "kind": "edit",
        "text": "t"
      }
    }
  },
  {
    "id": 24,
    "method": "session.queue",
    "params": {
      "session": "s",
      "id": "q",
      "action": {
        "kind": "move",
        "to": 1
      }
    }
  },
  {
    "id": 25,
    "method": "session.queue",
    "params": {
      "session": "s",
      "id": "q",
      "action": {
        "kind": "cancel"
      }
    }
  },
  {
    "id": 26,
    "method": "session.queue",
    "params": {
      "session": "s",
      "id": "q",
      "action": {
        "kind": "send"
      }
    }
  },
  {
    "id": 27,
    "method": "session.queue",
    "params": {
      "session": "s",
      "id": "q",
      "action": {
        "kind": "steer"
      }
    }
  },
  {
    "id": 28,
    "method": "session.git",
    "params": {
      "session": "s",
      "action": {
        "kind": "status"
      }
    }
  },
  {
    "id": 29,
    "method": "session.git",
    "params": {
      "session": "s",
      "action": {
        "kind": "commit",
        "message": "m",
        "branch": "main"
      }
    }
  },
  {
    "id": 30,
    "method": "session.git",
    "params": {
      "session": "s",
      "action": {
        "kind": "push",
        "branch": "main"
      }
    }
  },
  {
    "id": 31,
    "method": "session.git",
    "params": {
      "session": "s",
      "action": {
        "kind": "pr",
        "title": "t",
        "body": "b",
        "branch": "main"
      }
    }
  },
  {
    "id": 32,
    "method": "dirs.list",
    "params": {}
  },
  {
    "id": 33,
    "method": "dirs.list",
    "params": {
      "path": "p"
    }
  },
  {
    "id": 34,
    "method": "thread.read",
    "params": {
      "session": "",
      "thread": ""
    }
  },
  {
    "id": 35,
    "method": "thread.read",
    "params": {
      "session": "s",
      "thread": "main",
      "after": 1,
      "before": 9,
      "unwatch": false
    }
  },
  {
    "id": 36,
    "method": "followup.ask",
    "params": {
      "session": "s",
      "question": "q"
    }
  },
  {
    "id": 37,
    "method": "followup.ask",
    "params": {
      "session": "s",
      "question": "q",
      "earlier": [
        {
          "question": "q",
          "answer": "a"
        }
      ]
    }
  },
  {
    "id": 38,
    "method": "followup.ask",
    "params": {
      "session": "s",
      "question": "q",
      "model": "m",
      "level": "high"
    }
  },
  {
    "id": 39,
    "method": "files.tree",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 40,
    "method": "files.tree",
    "params": {
      "session": "s",
      "path": "p"
    }
  },
  {
    "id": 41,
    "method": "thread.turns",
    "params": {
      "session": "s",
      "thread": "main"
    }
  },
  {
    "id": 42,
    "method": "thread.turns",
    "params": {
      "session": "s",
      "thread": "main",
      "after": 1
    }
  },
  {
    "id": 43,
    "method": "files.find",
    "params": {
      "session": "s",
      "query": "f"
    }
  },
  {
    "id": 44,
    "method": "files.read",
    "params": {
      "session": "s",
      "path": "p"
    }
  },
  {
    "id": 45,
    "method": "files.diff",
    "params": {
      "session": "s"
    }
  },
  {
    "id": 46,
    "method": "files.diff",
    "params": {
      "session": "s",
      "turn": 3
    }
  },
  {
    "id": 47,
    "method": "agents.list",
    "params": {}
  },
  {
    "id": 48,
    "method": "agents.list",
    "params": {
      "catalog": "a",
      "refresh": true
    }
  },
  {
    "id": 49,
    "method": "agents.update",
    "params": {
      "op": "add",
      "decl": {
        "id": "a",
        "name": "A",
        "detect": "a",
        "command": [
          "a",
          "--acp"
        ],
        "main": {
          "mode": "m",
          "args": [
            "x"
          ]
        },
        "worker": {
          "args": [
            "y"
          ]
        }
      }
    }
  },
  {
    "id": 50,
    "method": "agents.update",
    "params": {
      "op": "add",
      "decl": {
        "id": "a",
        "name": "A",
        "detect": "a",
        "command": []
      }
    }
  },
  {
    "id": 51,
    "method": "agents.update",
    "params": {
      "op": "remove",
      "id": "a"
    }
  },
  {
    "id": 52,
    "method": "agents.update",
    "params": {
      "op": "enable",
      "id": "a",
      "on": true
    }
  },
  {
    "id": 53,
    "method": "agents.update",
    "params": {
      "op": "model",
      "agent": "a",
      "model": "m",
      "on": false
    }
  },
  {
    "id": 54,
    "method": "agents.update",
    "params": {
      "op": "add_model",
      "agent": "a",
      "model": "m"
    }
  },
  {
    "id": 55,
    "method": "agents.login",
    "params": {
      "agent": "a",
      "method": "m"
    }
  },
  {
    "id": 56,
    "method": "workflows.list"
  },
  {
    "id": 57,
    "method": "workflows.save",
    "params": {
      "workflow": {
        "name": "w",
        "roles": [],
        "prompt": "p",
        "default": false,
        "builtin": false
      }
    }
  },
  {
    "id": 58,
    "method": "workflows.save",
    "params": {
      "previous": "v",
      "workflow": {
        "name": "w",
        "roles": [
          {
            "name": "r",
            "agent": "a",
            "model": "m",
            "level": "l"
          },
          {
            "name": "r",
            "agent": "a"
          }
        ],
        "prompt": "p",
        "default": true,
        "builtin": false
      },
      "default_only": true
    }
  },
  {
    "id": 59,
    "method": "workflows.delete",
    "params": {
      "name": "w"
    }
  },
  {
    "id": 60,
    "method": "update.check"
  },
  {
    "id": 61,
    "method": "link.get"
  },
  {
    "id": 62,
    "method": "link.set",
    "params": {
      "via": "cloudflare",
      "url": "u",
      "code": "c"
    }
  },
  {
    "id": 63,
    "method": "link.set",
    "params": {
      "via": "tailscale"
    }
  },
  {
    "id": 64,
    "method": "link.deploy"
  },
  {
    "id": 65,
    "method": "link.deploy.cancel"
  },
  {
    "id": 66,
    "method": "mcp.list"
  },
  {
    "id": 67,
    "method": "mcp.save",
    "params": {
      "revision": "",
      "servers": {
        "mcpServers": {}
      }
    }
  },
  {
    "id": 68,
    "method": "mcp.save",
    "params": {
      "revision": "0123456789abcdef",
      "servers": {
        "mcpServers": {
          "e": {
            "type": "sse",
            "url": "u"
          },
          "h": {
            "type": "http",
            "url": "u",
            "headers": {
              "H": "v"
            }
          },
          "i": {
            "type": "stdio",
            "command": "c"
          },
          "s": {
            "command": "c",
            "args": [
              "a"
            ],
            "env": {
              "K": "v"
            },
            "disabled": true
          }
        }
      }
    }
  },
  {
    "id": 69,
    "method": "mcp.check",
    "params": {
      "name": "s",
      "revision": "0"
    }
  },
  {
    "id": 70,
    "method": "skills.list",
    "params": {
      "agent": "claude"
    }
  },
  {
    "id": 71,
    "method": "skills.list",
    "params": {
      "agent": "codex",
      "folder": "f",
      "after": "p"
    }
  },
  {
    "id": 72,
    "method": "skills.update",
    "params": {
      "agent": "claude",
      "name": "n",
      "enabled": false
    }
  },
  {
    "id": 73,
    "method": "automations.list"
  },
  {
    "id": 74,
    "method": "automations.save",
    "params": {
      "id": "",
      "name": "n",
      "prompt": "p",
      "dir": "/d",
      "agent": "a",
      "goal": false,
      "rule": {
        "kind": "once",
        "at": "2026-12-18T09:00"
      },
      "enabled": true,
      "creator": {
        "kind": "person"
      }
    }
  },
  {
    "id": 75,
    "method": "automations.save",
    "params": {
      "id": "i",
      "name": "n",
      "prompt": "p",
      "dir": "/d",
      "agent": "a",
      "model": "m",
      "level": "l",
      "permission": "ask",
      "goal": true,
      "rule": {
        "kind": "daily",
        "at": "09:00",
        "days": [
          1,
          5
        ]
      },
      "enabled": false,
      "creator": {
        "kind": "session",
        "id": "s"
      }
    }
  },
  {
    "id": 76,
    "method": "automations.save",
    "params": {
      "id": "",
      "name": "n",
      "prompt": "p",
      "dir": "/d",
      "agent": "a",
      "goal": false,
      "rule": {
        "kind": "every",
        "minutes": 5
      },
      "enabled": true,
      "creator": {
        "kind": "person"
      }
    }
  },
  {
    "id": 77,
    "method": "automations.delete",
    "params": {
      "id": "i"
    }
  },
  {
    "id": 78,
    "method": "automations.run",
    "params": {
      "id": "i"
    }
  }
];

export const frames: Frame[] = [
  {
    "type": "hello",
    "version": 4,
    "halted": "h",
    "deploy": {
      "state": "running",
      "started": 1,
      "step": "login"
    },
    "skipped": [
      {
        "id": "s",
        "reason": "r"
      }
    ],
    "skipped_more": 1
  },
  {
    "type": "fail",
    "id": 0,
    "error": {
      "kind": "bad_request",
      "message": "m"
    }
  },
  {
    "type": "session",
    "id": "s",
    "session": {
      "id": "s",
      "dir": "d",
      "agent": "a",
      "model": "m",
      "level": "l",
      "title": "t",
      "status": "waiting",
      "acp": "x",
      "base": "b",
      "workflow": "w",
      "workers": [
        {
          "role": {
            "name": "r",
            "agent": "a",
            "model": "m",
            "level": "l"
          },
          "acp": "y"
        },
        {
          "role": {
            "name": "s",
            "agent": "a"
          }
        }
      ],
      "goal": true,
      "tasks": "TASKS.md",
      "progress": {
        "open": 1,
        "done": 2,
        "failed": 0
      },
      "limit": {
        "turns": 2
      },
      "created": 1,
      "active": 2,
      "rev": 3,
      "commands": [
        {
          "name": "c",
          "description": "d",
          "hint": "h"
        }
      ],
      "context": {
        "used": 1,
        "size": 2
      },
      "retry_at": 4,
      "permission": "ask",
      "permits": [
        "p"
      ],
      "queue": [
        {
          "id": "q",
          "text": "t",
          "files": [
            {
              "kind": "image",
              "name": "n",
              "mime": "image/png",
              "path": "p",
              "size": 1
            }
          ]
        }
      ],
      "pinned": true,
      "archived": true,
      "seen": 1,
      "ended": 2,
      "attention": "plan",
      "undoable": 3,
      "partly": true,
      "pr": {
        "number": 1,
        "state": "draft",
        "url": "u"
      },
      "automation": "i"
    }
  },
  {
    "type": "session",
    "id": "s",
    "session": null
  },
  {
    "type": "events",
    "session": "s",
    "thread": "main",
    "events": [
      {
        "seq": 1,
        "at": 1,
        "type": "error",
        "message": "xQ￡`?ᎊ"
      },
      {
        "seq": 2,
        "at": 1,
        "type": "usage",
        "tokens": 11087804265959053479
      },
      {
        "seq": 3,
        "at": 1,
        "type": "status",
        "status": "waiting"
      },
      {
        "seq": 4,
        "at": 1,
        "type": "error",
        "message": "Ⱥ𞓫𝄗𜼱*",
        "kind": "too_large"
      },
      {
        "seq": 5,
        "at": 1,
        "type": "permission",
        "id": "",
        "tool": {
          "id": "\"}{\r",
          "title": "\\8",
          "kind": "search",
          "input": "}}\\\t",
          "output": "'ù?𝕆�e"
        },
        "options": [
          {
            "id": "",
            "name": "",
            "kind": "allow_once"
          },
          {
            "id": "",
            "name": "𐼰&",
            "kind": "allow_once"
          }
        ]
      },
      {
        "seq": 6,
        "at": 1,
        "type": "text",
        "text": ",l₳"
      },
      {
        "seq": 7,
        "at": 1,
        "type": "thought",
        "text": "BB"
      },
      {
        "seq": 8,
        "at": 1,
        "type": "error",
        "message": "",
        "kind": "bad_request"
      },
      {
        "seq": 9,
        "at": 1,
        "type": "text",
        "text": "1�𑓗"
      },
      {
        "seq": 10,
        "at": 1,
        "type": "thought",
        "text": "\\\""
      },
      {
        "seq": 11,
        "at": 1,
        "type": "status",
        "status": "stuck",
        "turn": 9888351434629892796
      },
      {
        "seq": 12,
        "at": 1,
        "type": "consult",
        "role": "ௌ",
        "ms": 16936454729553997422
      },
      {
        "seq": 13,
        "at": 1,
        "type": "user",
        "text": "",
        "files": [
          {
            "kind": "image",
            "name": "",
            "mime": "𐔲¥A🢵jோ",
            "path": "",
            "size": 18155257312376237107
          },
          {
            "kind": "file",
            "name": "\"ৌ\\ា",
            "mime": "/X.🕴)ે*;",
            "path": "/�=🠆{ⴭÐ𞹇",
            "size": 3876755634908885935
          }
        ]
      },
      {
        "seq": 14,
        "at": 1,
        "type": "tool",
        "id": "",
        "status": "failed",
        "input": -6415781574523016791,
        "output": ""
      },
      {
        "seq": 15,
        "at": 1,
        "type": "text",
        "text": "\n\"}\t"
      },
      {
        "seq": 16,
        "at": 1,
        "type": "user",
        "text": "*vㄧ\"\"",
        "files": [
          {
            "kind": "image",
            "name": "",
            "mime": "",
            "path": " \t",
            "size": 10072031264070730415
          }
        ]
      },
      {
        "seq": 17,
        "at": 1,
        "type": "tool",
        "id": "𑍳¥Ѩ*",
        "kind": "think",
        "status": "failed"
      },
      {
        "seq": 18,
        "at": 1,
        "type": "tool",
        "id": "n",
        "kind": "edit",
        "input": "*꧰$",
        "output": -8303456031171888080
      },
      {
        "seq": 19,
        "at": 1,
        "type": "user",
        "text": "ਫ਼",
        "files": [
          {
            "kind": "image",
            "name": "*ȺR",
            "mime": "🕴𛄲𑼡𑏇`",
            "path": "",
            "size": 9660078125356804737
          },
          {
            "kind": "file",
            "name": "",
            "mime": "",
            "path": "&𑤁",
            "size": 11725971334869122988
          }
        ]
      },
      {
        "seq": 20,
        "at": 1,
        "type": "permission",
        "id": "",
        "options": [
          {
            "id": "'Fੑ𞅎🕴ᨰ",
            "name": "?`'",
            "kind": "reject_always"
          }
        ],
        "outcome": "rejected"
      },
      {
        "seq": 21,
        "at": 1,
        "type": "plan",
        "steps": []
      },
      {
        "seq": 22,
        "at": 1,
        "type": "user",
        "text": "",
        "files": [
          {
            "kind": "file",
            "name": "",
            "path": "ⶬ",
            "size": 6437199038218683237
          }
        ]
      },
      {
        "seq": 23,
        "at": 1,
        "type": "error",
        "message": "",
        "kind": "too_large"
      },
      {
        "seq": 24,
        "at": 1,
        "type": "usage",
        "tokens": 2068368632484823190
      },
      {
        "seq": 25,
        "at": 1,
        "type": "tool",
        "id": "",
        "title": "ໆ\" ",
        "kind": "search",
        "status": "in_progress",
        "content": []
      },
      {
        "seq": 26,
        "at": 1,
        "type": "consult",
        "role": "",
        "ms": 17291374729333255789
      },
      {
        "seq": 27,
        "at": 1,
        "type": "usage",
        "tokens": 1980075123629225194
      },
      {
        "seq": 28,
        "at": 1,
        "type": "status",
        "status": "stuck"
      },
      {
        "seq": 29,
        "at": 1,
        "type": "tool",
        "id": ".\\",
        "title": "DXѨৢ\\|",
        "input": {
          "a": [
            1,
            "b",
            null,
            true
          ]
        },
        "output": {
          "a": [
            1,
            "b",
            null,
            true
          ]
        }
      },
      {
        "seq": 30,
        "at": 1,
        "type": "text",
        "text": ""
      },
      {
        "seq": 31,
        "at": 1,
        "type": "thought",
        "text": "𑤕?/3}$"
      },
      {
        "seq": 32,
        "at": 1,
        "type": "thought",
        "text": "`>Fd\"RᩨȺ"
      },
      {
        "seq": 33,
        "at": 1,
        "type": "usage",
        "tokens": 13625308545090440580
      },
      {
        "seq": 34,
        "at": 1,
        "type": "media",
        "kind": "resource",
        "mime": "𞹨]%𐞄"
      },
      {
        "seq": 35,
        "at": 1,
        "type": "text",
        "text": ""
      },
      {
        "seq": 36,
        "at": 1,
        "type": "status",
        "status": "running"
      },
      {
        "seq": 37,
        "at": 1,
        "type": "status",
        "status": "running",
        "turn": 17132218083068524001
      },
      {
        "seq": 38,
        "at": 1,
        "type": "usage",
        "tokens": 12391593691916258059
      },
      {
        "seq": 39,
        "at": 1,
        "type": "usage",
        "tokens": 10865033077887811544
      },
      {
        "seq": 40,
        "at": 1,
        "type": "thought",
        "text": ""
      },
      {
        "seq": 41,
        "at": 1,
        "type": "thought",
        "text": ""
      },
      {
        "seq": 42,
        "at": 1,
        "type": "user",
        "text": "\\\r \\",
        "turn": 8129680752341370111
      },
      {
        "seq": 43,
        "at": 1,
        "type": "consult",
        "role": "Ⴧ",
        "ms": 4015000465660440904
      },
      {
        "seq": 44,
        "at": 1,
        "type": "user",
        "text": "=<𛅤ₔ'/%Ⴭ",
        "files": [
          {
            "kind": "image",
            "name": "ⴧi6ý(:𱺗",
            "path": "",
            "size": 6276559359155424009
          }
        ],
        "turn": 16821398016283415331
      },
      {
        "seq": 45,
        "at": 1,
        "type": "error",
        "message": "{\\",
        "kind": "running"
      },
      {
        "seq": 46,
        "at": 1,
        "type": "plan",
        "steps": []
      },
      {
        "seq": 47,
        "at": 1,
        "type": "text",
        "text": ""
      },
      {
        "seq": 48,
        "at": 1,
        "type": "media",
        "kind": "image",
        "mime": "]7&$ժ𑚵O"
      },
      {
        "seq": 49,
        "at": 1,
        "type": "error",
        "message": "ַ𑽅':/ᵌѨ\\"
      },
      {
        "seq": 50,
        "at": 1,
        "type": "user",
        "text": "𑴼𞹺�",
        "turn": 6453845556000618630,
        "joined": true,
        "item": "i6453845556000618630"
      },
      {
        "seq": 51,
        "at": 1,
        "type": "tool",
        "id": "\r}",
        "title": "¥",
        "status": "completed"
      },
      {
        "seq": 52,
        "at": 1,
        "type": "user",
        "text": "{\t\n\"",
        "files": [
          {
            "kind": "image",
            "name": "Ό🢱𛅕𐻼]𑵨y",
            "mime": "�q�<:ᏽග",
            "path": "𐧆𐦒𐞌H🂲ꠎୋ𑯸",
            "size": 14139560373371413233
          },
          {
            "kind": "image",
            "name": "h[/🡖5🕴iS",
            "mime": "`H𐇨L᜶Ѩ?ᤒ",
            "path": "a𞟫🕴!*¥",
            "size": 13270315017239262049
          }
        ]
      },
      {
        "seq": 53,
        "at": 1,
        "type": "usage",
        "tokens": 6446970190498342998
      },
      {
        "seq": 54,
        "at": 1,
        "type": "error",
        "message": ":*p"
      },
      {
        "seq": 55,
        "at": 1,
        "type": "user",
        "text": "F`༑",
        "files": [
          {
            "kind": "image",
            "name": "\r{",
            "path": "",
            "size": 14494156496641077845
          },
          {
            "kind": "file",
            "name": "bt𑶐",
            "mime": "\"\t",
            "path": "",
            "size": 7066740940054801253
          }
        ]
      },
      {
        "seq": 56,
        "at": 1,
        "type": "consult",
        "role": "",
        "ms": 18320002281477738550
      },
      {
        "seq": 57,
        "at": 1,
        "type": "tool",
        "id": "ଇ¥&%𐠙",
        "status": "completed",
        "input": "{\\\\",
        "output": -5171281150495389565,
        "content": []
      },
      {
        "seq": 58,
        "at": 1,
        "type": "error",
        "message": "",
        "kind": "goal_limit"
      },
      {
        "seq": 59,
        "at": 1,
        "type": "status",
        "status": "done",
        "turn": 7389157808249432362
      },
      {
        "seq": 60,
        "at": 1,
        "type": "status",
        "status": "stuck",
        "turn": 6933035709101534850
      },
      {
        "seq": 61,
        "at": 1,
        "type": "error",
        "message": "\\",
        "kind": "running"
      },
      {
        "seq": 62,
        "at": 1,
        "type": "media",
        "kind": "resource",
        "mime": "",
        "name": "\t"
      },
      {
        "seq": 63,
        "at": 1,
        "type": "text",
        "text": "?𞹂=`"
      },
      {
        "seq": 64,
        "at": 1,
        "type": "user",
        "text": "𑏗𑏘",
        "files": [
          {
            "kind": "image",
            "name": "",
            "path": "",
            "size": 15123013662199693497
          },
          {
            "kind": "image",
            "name": "}{",
            "mime": "\"",
            "path": "",
            "size": 582021536691981112
          }
        ]
      },
      {
        "seq": 65,
        "at": 1,
        "type": "user",
        "text": "u",
        "files": [
          {
            "kind": "image",
            "name": "n",
            "mime": "image/png",
            "path": "p",
            "size": 1
          }
        ],
        "turn": 1
      },
      {
        "seq": 66,
        "at": 1,
        "type": "media",
        "kind": "image",
        "mime": "image/png",
        "uri": "u",
        "name": "n"
      },
      {
        "seq": 67,
        "at": 1,
        "type": "tool",
        "id": "t",
        "title": "T",
        "kind": "edit",
        "status": "failed",
        "input": {
          "a": 1
        },
        "output": "o",
        "content": [
          {
            "type": "content",
            "content": {
              "type": "text",
              "text": "x"
            }
          },
          {
            "type": "diff",
            "path": "/p",
            "oldText": "a",
            "newText": "b"
          }
        ]
      },
      {
        "seq": 68,
        "at": 1,
        "type": "plan",
        "steps": [
          {
            "content": "c",
            "priority": "high",
            "status": "pending"
          }
        ]
      },
      {
        "seq": 69,
        "at": 1,
        "type": "permission",
        "id": "p",
        "tool": {
          "id": "t",
          "title": "T",
          "kind": "edit",
          "status": "failed",
          "input": {
            "a": 1
          },
          "output": "o",
          "content": [
            {
              "type": "content",
              "content": {
                "type": "text",
                "text": "x"
              }
            },
            {
              "type": "diff",
              "path": "/p",
              "oldText": "a",
              "newText": "b"
            }
          ]
        },
        "options": [
          {
            "id": "o",
            "name": "O",
            "kind": "allow_once"
          }
        ],
        "outcome": {
          "chosen": "o"
        }
      },
      {
        "seq": 70,
        "at": 1,
        "type": "user",
        "text": "u",
        "turn": 1,
        "joined": true,
        "item": "q"
      },
      {
        "seq": 71,
        "at": 1,
        "type": "status",
        "status": "running",
        "turn": 1
      },
      {
        "seq": 72,
        "at": 1,
        "type": "error",
        "message": "m",
        "kind": "needs_login"
      }
    ]
  },
  {
    "type": "automations",
    "automations": [
      {
        "automation": {
          "id": "i",
          "name": "n",
          "prompt": "p",
          "dir": "/d",
          "agent": "a",
          "goal": false,
          "rule": {
            "kind": "every",
            "minutes": 5
          },
          "enabled": true,
          "creator": {
            "kind": "person"
          }
        },
        "next": 1
      }
    ]
  },
  {
    "type": "halted",
    "halted": "h"
  },
  {
    "type": "halted"
  },
  {
    "type": "deploy",
    "deploy": {
      "state": "running",
      "started": 1,
      "step": "pair"
    }
  },
  {
    "type": "deploy",
    "deploy": {
      "state": "done",
      "started": 1,
      "url": "u",
      "code": "c",
      "expires": 1
    }
  },
  {
    "type": "deploy",
    "deploy": {
      "state": "failed",
      "started": 1,
      "message": "m"
    }
  },
  {
    "type": "deploy"
  },
  {
    "type": "event",
    "session": "s",
    "thread": "main",
    "event": {
      "seq": 1,
      "at": 1,
      "type": "error",
      "message": "xQ￡`?ᎊ"
    }
  },
  {
    "type": "event",
    "session": "s",
    "thread": "main",
    "event": {
      "seq": 2,
      "at": 1,
      "type": "usage",
      "tokens": 11087804265959053479
    }
  },
  {
    "type": "reply",
    "id": 0,
    "reply": {
      "method": "sessions.list",
      "result": {
        "sessions": [
          {
            "id": "s",
            "dir": "d",
            "agent": "a",
            "title": "t",
            "status": "waiting",
            "goal": false,
            "created": 1,
            "active": 2,
            "rev": 0
          },
          {
            "id": "s",
            "dir": "d",
            "agent": "a",
            "model": "m",
            "level": "l",
            "title": "t",
            "status": "waiting",
            "acp": "x",
            "base": "b",
            "workflow": "w",
            "workers": [
              {
                "role": {
                  "name": "r",
                  "agent": "a",
                  "model": "m",
                  "level": "l"
                },
                "acp": "y"
              },
              {
                "role": {
                  "name": "s",
                  "agent": "a"
                }
              }
            ],
            "goal": true,
            "tasks": "TASKS.md",
            "progress": {
              "open": 1,
              "done": 2,
              "failed": 0
            },
            "limit": {
              "turns": 2
            },
            "created": 1,
            "active": 2,
            "rev": 3,
            "commands": [
              {
                "name": "c",
                "description": "d",
                "hint": "h"
              }
            ],
            "context": {
              "used": 1,
              "size": 2
            },
            "retry_at": 4,
            "permission": "ask",
            "permits": [
              "p"
            ],
            "queue": [
              {
                "id": "q",
                "text": "t",
                "files": [
                  {
                    "kind": "image",
                    "name": "n",
                    "mime": "image/png",
                    "path": "p",
                    "size": 1
                  }
                ]
              }
            ],
            "pinned": true,
            "archived": true,
            "seen": 1,
            "ended": 2,
            "attention": "plan",
            "undoable": 3,
            "partly": true,
            "pr": {
              "number": 1,
              "state": "draft",
              "url": "u"
            },
            "automation": "i"
          },
          {
            "id": "s",
            "dir": "d",
            "agent": "a",
            "title": "t",
            "status": "waiting",
            "goal": false,
            "created": 1,
            "active": 2,
            "rev": 0,
            "offers": "o"
          }
        ],
        "more": true
      }
    }
  },
  {
    "type": "reply",
    "id": 1,
    "reply": {
      "method": "session.create",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "model": "m",
        "level": "l",
        "title": "t",
        "status": "waiting",
        "acp": "x",
        "base": "b",
        "workflow": "w",
        "workers": [
          {
            "role": {
              "name": "r",
              "agent": "a",
              "model": "m",
              "level": "l"
            },
            "acp": "y"
          },
          {
            "role": {
              "name": "s",
              "agent": "a"
            }
          }
        ],
        "goal": true,
        "tasks": "TASKS.md",
        "progress": {
          "open": 1,
          "done": 2,
          "failed": 0
        },
        "limit": {
          "turns": 2
        },
        "created": 1,
        "active": 2,
        "rev": 3,
        "commands": [
          {
            "name": "c",
            "description": "d",
            "hint": "h"
          }
        ],
        "context": {
          "used": 1,
          "size": 2
        },
        "retry_at": 4,
        "permission": "ask",
        "permits": [
          "p"
        ],
        "queue": [
          {
            "id": "q",
            "text": "t",
            "files": [
              {
                "kind": "image",
                "name": "n",
                "mime": "image/png",
                "path": "p",
                "size": 1
              }
            ]
          }
        ],
        "pinned": true,
        "archived": true,
        "seen": 1,
        "ended": 2,
        "attention": "plan",
        "undoable": 3,
        "partly": true,
        "pr": {
          "number": 1,
          "state": "draft",
          "url": "u"
        },
        "automation": "i"
      }
    }
  },
  {
    "type": "reply",
    "id": 2,
    "reply": {
      "method": "session.send"
    }
  },
  {
    "type": "reply",
    "id": 3,
    "reply": {
      "method": "session.stop"
    }
  },
  {
    "type": "reply",
    "id": 4,
    "reply": {
      "method": "session.delete"
    }
  },
  {
    "type": "reply",
    "id": 5,
    "reply": {
      "method": "session.goal",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "title": "t",
        "status": "waiting",
        "goal": false,
        "created": 1,
        "active": 2,
        "rev": 0
      }
    }
  },
  {
    "type": "reply",
    "id": 6,
    "reply": {
      "method": "session.config",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "title": "t",
        "status": "waiting",
        "goal": false,
        "created": 1,
        "active": 2,
        "rev": 0
      }
    }
  },
  {
    "type": "reply",
    "id": 7,
    "reply": {
      "method": "session.swarm",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "title": "t",
        "status": "waiting",
        "goal": false,
        "created": 1,
        "active": 2,
        "rev": 0
      }
    }
  },
  {
    "type": "reply",
    "id": 8,
    "reply": {
      "method": "session.permit",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "title": "t",
        "status": "waiting",
        "goal": false,
        "created": 1,
        "active": 2,
        "rev": 0
      }
    }
  },
  {
    "type": "reply",
    "id": 9,
    "reply": {
      "method": "session.rewind"
    }
  },
  {
    "type": "reply",
    "id": 10,
    "reply": {
      "method": "session.queue",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "title": "t",
        "status": "waiting",
        "goal": false,
        "created": 1,
        "active": 2,
        "rev": 0
      }
    }
  },
  {
    "type": "reply",
    "id": 11,
    "reply": {
      "method": "session.update",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "title": "t",
        "status": "waiting",
        "goal": false,
        "created": 1,
        "active": 2,
        "rev": 0
      }
    }
  },
  {
    "type": "reply",
    "id": 12,
    "reply": {
      "method": "session.git",
      "result": null
    }
  },
  {
    "type": "reply",
    "id": 13,
    "reply": {
      "method": "session.git",
      "result": {
        "branch": "b",
        "upstream": null,
        "ahead": 1,
        "changed": 2,
        "pr": {
          "number": 1,
          "state": "merged",
          "url": "u"
        },
        "pr_error": null
      }
    }
  },
  {
    "type": "reply",
    "id": 14,
    "reply": {
      "method": "session.commands",
      "result": {
        "offers": "o",
        "commands": [
          {
            "name": "c",
            "description": "d",
            "hint": "h"
          }
        ]
      }
    }
  },
  {
    "type": "reply",
    "id": 15,
    "reply": {
      "method": "dirs.list",
      "result": {
        "path": "p",
        "parent": null,
        "dirs": [
          {
            "name": "n",
            "path": "p"
          }
        ],
        "unlisted": "too_large"
      }
    }
  },
  {
    "type": "reply",
    "id": 16,
    "reply": {
      "method": "thread.read",
      "result": [
        {
          "seq": 1,
          "at": 1,
          "type": "error",
          "message": "xQ￡`?ᎊ"
        },
        {
          "seq": 2,
          "at": 1,
          "type": "usage",
          "tokens": 11087804265959053479
        }
      ]
    }
  },
  {
    "type": "reply",
    "id": 17,
    "reply": {
      "method": "thread.turns",
      "result": {
        "turns": [
          {
            "seq": 1,
            "at": 2,
            "turn": 1,
            "text": "t"
          },
          {
            "seq": 3,
            "at": 4,
            "text": ""
          }
        ],
        "more": true
      }
    }
  },
  {
    "type": "reply",
    "id": 18,
    "reply": {
      "method": "followup.ask",
      "result": {
        "text": "t",
        "tokens": null
      }
    }
  },
  {
    "type": "reply",
    "id": 19,
    "reply": {
      "method": "followup.ask",
      "result": {
        "text": "t",
        "tokens": 3
      }
    }
  },
  {
    "type": "reply",
    "id": 20,
    "reply": {
      "method": "files.tree",
      "result": [
        {
          "path": "p",
          "dir": true,
          "changed": false
        }
      ]
    }
  },
  {
    "type": "reply",
    "id": 21,
    "reply": {
      "method": "files.find",
      "result": {
        "entries": [
          {
            "path": "p/f",
            "dir": false,
            "changed": true
          }
        ],
        "truncated": false
      }
    }
  },
  {
    "type": "reply",
    "id": 22,
    "reply": {
      "method": "files.read",
      "result": {
        "text": "t"
      }
    }
  },
  {
    "type": "reply",
    "id": 23,
    "reply": {
      "method": "files.diff",
      "result": {
        "text": "d"
      }
    }
  },
  {
    "type": "reply",
    "id": 24,
    "reply": {
      "method": "agents.list",
      "result": {
        "agents": [
          {
            "decl": {
              "id": "a",
              "name": "A",
              "detect": "a",
              "command": [
                "a"
              ],
              "main": {
                "mode": "m",
                "args": [
                  "x"
                ]
              }
            },
            "builtin": true,
            "found": {
              "id": "a",
              "path": "/a",
              "version": {
                "Ok": "1"
              }
            },
            "enabled": {
              "on": true,
              "models": [
                "m"
              ],
              "manual": [
                "n"
              ]
            },
            "checks": {
              "stream": {
                "result": "pass"
              },
              "resume": {
                "result": "fail",
                "detail": "d"
              }
            },
            "fit": "worker",
            "checking": true,
            "caps": {
              "resume": true,
              "fork": true,
              "image": true,
              "resource": true,
              "modes": [
                {
                  "id": "m",
                  "name": "M"
                }
              ],
              "auth": [
                {
                  "id": "x",
                  "name": "X",
                  "terminal": {
                    "args": [
                      "l"
                    ],
                    "env": {
                      "K": "V"
                    }
                  }
                },
                {
                  "id": "y",
                  "name": "Y"
                }
              ]
            },
            "login": true,
            "catalog": {
              "models": [
                {
                  "id": "m",
                  "name": "M"
                }
              ],
              "current": "m",
              "levels": [
                {
                  "id": "l",
                  "name": "L"
                }
              ]
            }
          },
          {
            "decl": {
              "id": "b",
              "name": "B",
              "detect": "b",
              "command": [
                "b"
              ]
            },
            "builtin": false,
            "found": {
              "id": "b",
              "path": "/b",
              "version": {
                "Err": "e"
              }
            },
            "enabled": {
              "on": false,
              "models": [],
              "manual": []
            },
            "checks": null,
            "fit": "unusable",
            "checking": false,
            "login": false
          }
        ],
        "catalog": {
          "models": [
            {
              "id": "m",
              "name": "M"
            }
          ],
          "current": "m",
          "levels": [
            {
              "id": "l",
              "name": "L"
            }
          ]
        }
      }
    }
  },
  {
    "type": "reply",
    "id": 25,
    "reply": {
      "method": "agents.update"
    }
  },
  {
    "type": "reply",
    "id": 26,
    "reply": {
      "method": "agents.login",
      "result": {
        "agents": [
          {
            "decl": {
              "id": "a",
              "name": "A",
              "detect": "a",
              "command": [
                "a"
              ],
              "main": {
                "mode": "m",
                "args": [
                  "x"
                ]
              }
            },
            "builtin": true,
            "found": {
              "id": "a",
              "path": "/a",
              "version": {
                "Ok": "1"
              }
            },
            "enabled": {
              "on": true,
              "models": [
                "m"
              ],
              "manual": [
                "n"
              ]
            },
            "checks": {
              "stream": {
                "result": "pass"
              },
              "resume": {
                "result": "fail",
                "detail": "d"
              }
            },
            "fit": "worker",
            "checking": true,
            "caps": {
              "resume": true,
              "fork": true,
              "image": true,
              "resource": true,
              "modes": [
                {
                  "id": "m",
                  "name": "M"
                }
              ],
              "auth": [
                {
                  "id": "x",
                  "name": "X",
                  "terminal": {
                    "args": [
                      "l"
                    ],
                    "env": {
                      "K": "V"
                    }
                  }
                },
                {
                  "id": "y",
                  "name": "Y"
                }
              ]
            },
            "login": true,
            "catalog": {
              "models": [
                {
                  "id": "m",
                  "name": "M"
                }
              ],
              "current": "m",
              "levels": [
                {
                  "id": "l",
                  "name": "L"
                }
              ]
            }
          }
        ],
        "catalog": null
      }
    }
  },
  {
    "type": "reply",
    "id": 27,
    "reply": {
      "method": "workflows.list",
      "result": [
        {
          "name": "w",
          "roles": [
            {
              "name": "r",
              "agent": "a",
              "model": "m",
              "level": "l"
            }
          ],
          "prompt": "p",
          "default": true,
          "builtin": false
        }
      ]
    }
  },
  {
    "type": "reply",
    "id": 28,
    "reply": {
      "method": "workflows.save"
    }
  },
  {
    "type": "reply",
    "id": 29,
    "reply": {
      "method": "workflows.delete"
    }
  },
  {
    "type": "reply",
    "id": 30,
    "reply": {
      "method": "update.check",
      "result": {
        "current": "0.1.2",
        "latest": "0.1.3",
        "url": "u",
        "newer": true
      }
    }
  },
  {
    "type": "reply",
    "id": 31,
    "reply": {
      "method": "link.get",
      "result": {
        "via": {
          "via": "tailscale",
          "login": "l"
        },
        "online": true,
        "revoked": false,
        "expired": false
      }
    }
  },
  {
    "type": "reply",
    "id": 32,
    "reply": {
      "method": "link.get",
      "result": {
        "via": {
          "via": "cloudflare",
          "url": "u"
        },
        "online": false,
        "revoked": true,
        "expired": true
      }
    }
  },
  {
    "type": "reply",
    "id": 33,
    "reply": {
      "method": "link.get",
      "result": {
        "via": null,
        "online": false,
        "revoked": false,
        "expired": false
      }
    }
  },
  {
    "type": "reply",
    "id": 34,
    "reply": {
      "method": "link.set",
      "result": {
        "login": null,
        "id": "i"
      }
    }
  },
  {
    "type": "reply",
    "id": 35,
    "reply": {
      "method": "link.set",
      "result": {
        "login": "l"
      }
    }
  },
  {
    "type": "reply",
    "id": 36,
    "reply": {
      "method": "link.deploy"
    }
  },
  {
    "type": "reply",
    "id": 37,
    "reply": {
      "method": "link.deploy.cancel"
    }
  },
  {
    "type": "reply",
    "id": 38,
    "reply": {
      "method": "mcp.list",
      "result": {
        "servers": [
          {
            "name": "n",
            "server": {
              "type": "http",
              "url": "u"
            },
            "missing": [
              "V"
            ]
          }
        ],
        "revision": "r"
      }
    }
  },
  {
    "type": "reply",
    "id": 39,
    "reply": {
      "method": "mcp.save",
      "result": {
        "servers": [],
        "revision": "r"
      }
    }
  },
  {
    "type": "reply",
    "id": 40,
    "reply": {
      "method": "mcp.check",
      "result": {
        "tools": [
          "t"
        ]
      }
    }
  },
  {
    "type": "reply",
    "id": 41,
    "reply": {
      "method": "skills.list",
      "result": {
        "skills": [
          {
            "name": "n",
            "description": "d",
            "path": "p",
            "folder": "f",
            "enabled": false
          },
          {
            "name": "b",
            "description": "",
            "path": "q",
            "enabled": true,
            "problem": "why"
          }
        ],
        "more": true
      }
    }
  },
  {
    "type": "reply",
    "id": 42,
    "reply": {
      "method": "skills.update"
    }
  },
  {
    "type": "reply",
    "id": 43,
    "reply": {
      "method": "automations.list",
      "result": [
        {
          "automation": {
            "id": "i",
            "name": "n",
            "prompt": "p",
            "dir": "/d",
            "agent": "a",
            "goal": false,
            "rule": {
              "kind": "every",
              "minutes": 5
            },
            "enabled": true,
            "creator": {
              "kind": "person"
            }
          },
          "next": 1
        }
      ]
    }
  },
  {
    "type": "reply",
    "id": 44,
    "reply": {
      "method": "automations.save",
      "result": {
        "automation": {
          "id": "i",
          "name": "n",
          "prompt": "p",
          "dir": "/d",
          "agent": "a",
          "goal": false,
          "rule": {
            "kind": "every",
            "minutes": 5
          },
          "enabled": true,
          "creator": {
            "kind": "person"
          }
        },
        "next": null,
        "error": "e"
      }
    }
  },
  {
    "type": "reply",
    "id": 45,
    "reply": {
      "method": "automations.delete"
    }
  },
  {
    "type": "reply",
    "id": 46,
    "reply": {
      "method": "automations.run",
      "result": {
        "id": "s",
        "dir": "d",
        "agent": "a",
        "title": "t",
        "status": "waiting",
        "goal": false,
        "created": 1,
        "active": 2,
        "rev": 0,
        "automation": "i"
      }
    }
  }
];
