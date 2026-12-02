import { ValidateBy } from "class-validator";
import {
  isStrongPassword,
  PASSWORD_POLICY_MESSAGE,
} from "../auth/password.js";

/** A newly chosen password must meet the shared password rules. */
export const StrongPassword = () =>
  ValidateBy({
    name: "strongPassword",
    validator: {
      validate: (value) => isStrongPassword(value),
      defaultMessage: () => PASSWORD_POLICY_MESSAGE,
    },
  });
