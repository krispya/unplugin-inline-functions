import * as t from '@babel/types';

/** The name on either side of an import or export specifier, which can be a string literal. */
export function specifierName(node: t.Identifier | t.StringLiteral) {
	return t.isIdentifier(node) ? node.name : node.value;
}
