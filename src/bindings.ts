interface OptionalBindings {
  readonly UPLOAD_ACCESS_CODE?: string;
  // Required outside localhost; see src/services/access-service.ts.
  readonly ACCESS_TEAM_DOMAIN?: string;
  readonly ACCESS_AUD?: string;
}

export type Bindings = Env & OptionalBindings;
