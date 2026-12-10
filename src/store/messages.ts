import { defineStore } from 'pinia';
import { removeFromArray } from '../utils';
import { errorText, generateBugReport } from '../utils/bugReport';

const detailsOf = (error?: Error) => error && errorText(error);

export enum MessageType {
  Error,
  Warning,
  Info,
  Success,
}

export type MessageOptions = {
  details?: string;
  persist?: boolean;
};

export interface Message {
  id: string;
  type: MessageType;
  title: string;
  options: MessageOptions;
  bugReport?: string;
}

export type ErrorOptions = {
  error?: Error;
  details?: string;
  persist?: boolean;
};

export type UpdateProgressFunction = (progress: number) => void;
export type TaskFunction = (updateProgress?: UpdateProgressFunction) => any;

interface State {
  _nextID: number;
  byID: Record<string, Message>;
  msgList: string[];
}

// The reporter reads application state that an error may have just corrupted,
// and it runs before the message exists, so a throw here costs the user the
// message itself.
function describeBug(error?: Error) {
  try {
    return generateBugReport(error);
  } catch {
    return 'Bug report unavailable';
  }
}

export const useMessageStore = defineStore('message', {
  state: (): State => ({
    _nextID: 1,
    byID: {},
    msgList: [],
  }),
  getters: {
    messages(): Array<Message> {
      return this.msgList.map((id: string) => this.byID[id]);
    },
    // only info, error, warn
    importantMessages(): Array<Message> {
      return this.messages.filter((msg) => msg.type !== MessageType.Success);
    },
  },
  actions: {
    addError(title: string, opts?: ErrorOptions) {
      console.error(title, opts?.error ?? opts?.details);

      return this._addMessage(
        {
          type: MessageType.Error,
          title,
          bugReport: describeBug(opts?.error),
        },
        {
          details: opts?.details ?? detailsOf(opts?.error),
          persist: opts?.persist ?? false,
        }
      );
    },
    /**
     * Adds a warning message.
     * @param title message title
     * @param opts a string containing details or a MessageOptions
     */
    addWarning(title: string, details?: string | MessageOptions) {
      return this._addMessage(
        {
          type: MessageType.Warning,
          title,
        },
        details
      );
    },
    /**
     * Adds a success message.
     * @param title message title
     * @param opts a string containing details or a MessageOptions
     */
    addInfo(title: string, details?: string | MessageOptions) {
      return this._addMessage(
        {
          type: MessageType.Info,
          title,
        },
        details
      );
    },
    /**
     * Adds a success message.
     * @param title message title
     * @param opts a string containing details or a MessageOptions
     */
    addSuccess(title: string, details?: string | MessageOptions) {
      return this._addMessage(
        {
          type: MessageType.Success,
          title,
        },
        details
      );
    },
    clearOne(id: string) {
      if (id in this.byID) {
        removeFromArray(this.msgList, id);
        delete this.byID[id];
      }
    },
    clearAll() {
      this.byID = {};
      this.msgList = [];
    },
    _addMessage(
      msg: Omit<Message, 'id' | 'options'>,
      details?: string | MessageOptions
    ) {
      const id = String(this._nextID++);
      const options: MessageOptions = {
        persist: false,
        ...(typeof details === 'string' ? { details } : details),
      };
      this.byID[id] = {
        ...msg,
        options,
        id,
      };
      this.msgList.push(id);
      return id;
    },
  },
});

/**
 * Reports a warning both to the console and to the user. addWarning does not
 * log on its own, unlike addError, so the two go together.
 */
export const surfaceWarning = (title: string, message: string) => {
  console.warn(message);
  useMessageStore().addWarning(title, message);
};

export const reportError = (title: string, options: ErrorOptions) => {
  useMessageStore().addError(title, options);
};
