/** One recipe page after the server has normalized it. Text only. */
export type ImageIngredientDraft = {
  name: string;
  amountText: string | null;
  group: string | null;
  note: string | null;
  imageIndex: number | null;
};

export type ImageStepDraft = {
  heading: string | null;
  text: string;
  imageIndex: number | null;
};

export type ImageRecipeDraft = {
  title: string;
  servingsText: string | null;
  servings: number | null;
  ingredients: ImageIngredientDraft[];
  steps: ImageStepDraft[];
  uncertain: string[];
};

export type ImageJpegPayload = {
  mimeType: 'image/jpeg';
  data: string;
};
