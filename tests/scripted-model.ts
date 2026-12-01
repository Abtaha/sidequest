import { type z } from "zod";
import { type Model } from "../src/server/sidequest/model";
export class QueueModel implements Model {
  readonly inputs: {
    task: string;
    data: unknown;
    promptSchema?: z.ZodType<unknown>;
  }[] = [];
  constructor(public replies: unknown[]) {}
  async generate<T>(
    task: string,
    schema: z.ZodType<T>,
    data: unknown,
    promptSchema?: z.ZodType<unknown>,
  ): Promise<T> {
    this.inputs.push({ task, data, promptSchema });
    if (!this.replies.length) throw new Error("No scripted model response");
    return schema.parse(this.replies.shift());
  }
}
