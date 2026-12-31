/** POST routes with multipart bodies. Hono registers them with ":id" as the parameter. */
export const uploadPaths = {
    mockup: <Id extends string>(projectId: Id) => `/projects/${projectId}/mockups` as const,
    version: <Id extends string>(mockupId: Id) => `/mockups/${mockupId}/versions` as const,
};

export const sharePath = (token: string) => `/s/${token}`;
export const contentPath = <Path extends string>(reviewPath: Path) =>
    `${reviewPath}/content` as const;
