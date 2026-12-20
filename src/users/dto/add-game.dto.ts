import { IsUUID } from 'class-validator';

/** Body for `POST /users/me/games` — add a game to the customer's shelf. */
export class AddGameDto {
  @IsUUID()
  gameId!: string;
}
