import { Type } from "typebox";
export const TWEAK_PARAM_SCHEMA = Type.Object({
	goal_id: Type.String({ description: "ID of the currently focused active goal to revise. Read it from get_goal or the injected goal context." }),
	reason: Type.String({ description: "Why this revision is proposed. Shown to the user above the diff; not written into the goal." }),
}, { additionalProperties: false });
