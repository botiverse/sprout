// Flow is not parsed in this fork: `isFlowEnabled` is the constant false, so none of
// these is ever called and a bundler drops them with the branches that name them.
const never = (..._args: unknown[]): boolean => false;
export const flowAfterParseClassSuper = never;
export const flowAfterParseVarHead = never;
export const flowParseArrow = never;
export const flowParseAssignableListItemTypes = never;
export const flowParseExportDeclaration = never;
export const flowParseExportStar = never;
export const flowParseFunctionBodyAndFinish = never;
export const flowParseIdentifierStatement = never;
export const flowParseImportSpecifier = never;
export const flowParseMaybeAssign = never;
export const flowParseSubscript = never;
export const flowParseSubscripts = never;
export const flowParseTypeAnnotation = never;
export const flowParseTypeParameterDeclaration = never;
export const flowParseVariance = never;
export const flowShouldDisallowExportDefaultSpecifier = never;
export const flowShouldParseExportDeclaration = never;
export const flowShouldParseExportStar = never;
export const flowStartParseAsyncArrowFromCallExpression = never;
export const flowStartParseFunctionParams = never;
export const flowStartParseImportSpecifiers = never;
export const flowStartParseNewArguments = never;
export const flowStartParseObjPropValue = never;
export const flowTryParseExportDefaultExpression = never;
export const flowTryParseStatement = never;
