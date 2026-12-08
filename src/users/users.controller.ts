import { Controller ,Get, Param, ParseIntPipe, Req, Res, UseGuards} from '@nestjs/common';
import { UsersService } from './users.service.js';
import type { Response ,Request} from 'express';
import { AuthGuard } from '@nestjs/passport';



@Controller('users')

export class UsersController {
  constructor(private readonly usersService: UsersService) {}

    @UseGuards(AuthGuard('supabase'))
    @Get("me")
     getProfile(@Req() req:any) {
    return req.user;
  }

 
  


}
